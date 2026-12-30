/**
 * The existing device's half of a link,
 * against an in-memory relay and a new phone played step by step.
 *
 * What it must hold, each with the mutation that breaks it:
 *   - no CHALLENGE before a HELLO that parses;
 *   - no code field before the reveal opens the commit;
 *   - nothing in slot 4 before the code AND the step-up;
 *   - one try at the code;
 *   - the phrase read after the step-up, once, and sealed to the HELLO's
 *     ephemeral key for this transcript;
 *   - the approval asked for exactly the device id and keys the HELLO named.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { runRngHealthCheck } from "@/data/crypto/rng/healthCheck";
import * as core from "@/data/crypto/core";
import { CURRENT_SUITE } from "@/data/crypto/v2/cipherSuite";
import {
  decodeLinkChallenge,
  decodeLinkQr,
  decodeLinkSlot4,
  drawLinkEphemeral,
  encodeLinkHello,
  encodeLinkReveal,
  linkCode,
  linkCommit,
  linkRelayAuth,
  linkSlotKey,
  linkTranscriptHash,
  openLinkGrant,
  openLinkSlot,
  sealLinkSlot,
  type LinkHelloFields,
  type LinkQr,
} from "@/data/crypto/v2/deviceLink";
import {
  LinkRefusedError,
  offerLink,
  type LinkedDevicePin,
  type OfferLinkDeps,
  type OfferState,
} from "@/core/use-cases/deviceLink/offerLink";
import { linkAbortReason } from "@/core/use-cases/deviceLink/linkRelay";
import { joinAdmissionOf } from "@/core/use-cases/deviceAdmission/answerJoinRequest";
import { isDeviceLinkReason } from "@/data/crypto/v2/deviceLink";
import { deviceLinkProblem, ERROR_CODES } from "@/shared/errorMessages";
import { relayDouble, until, virtualTimer, type RelayDouble } from "../helpers/linkRelayDouble";
import { reactNativeAbortController } from "../helpers/reactNativeAbort";

beforeAll(() => runRngHealthCheck());

const PHRASE =
  "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about";

interface World {
  relay: RelayDouble;
  timer: ReturnType<typeof virtualTimer>;
  states: OfferState[];
  calls: string[];
  approved: LinkedDevicePin[];
  deps: OfferLinkDeps;
}

function world(over: Partial<OfferLinkDeps> = {}): World {
  const relay = relayDouble();
  const timer = virtualTimer();
  const calls: string[] = [];
  const approved: LinkedDevicePin[] = [];
  const deps: OfferLinkDeps = {
    relay,
    timer,
    suite: CURRENT_SUITE.id,
    preconditions: async () => null,
    joinAdmission: async () => {
      calls.push("admission");
      return null;
    },
    recheckBeforeGrant: async () => {
      calls.push("recheck");
      return null;
    },
    takeToken: async () => {
      calls.push("token");
      return { e: 202611, t: "t", y: "y" };
    },
    stepUp: async () => {
      calls.push("stepUp");
      return true;
    },
    readPhrase: async () => {
      calls.push("readPhrase");
      return PHRASE;
    },
    ownChain: async () => ({
      userId: "11111111-1111-4111-8111-111111111111",
      accountPublicKey: new Uint8Array(32).fill(0x31),
      genesisHash: new Uint8Array(32).fill(0x21),
      headVersion: 4,
      headHash: new Uint8Array(32).fill(0x22),
    }),
    approve: async pin => {
      approved.push(pin);
      return "linked";
    },
    onApproving: () => {
      calls.push("onApproving");
    },
    log: () => undefined,
    ...over,
  };
  return { relay, timer, states: [], calls, approved, deps };
}

/** The new phone, played by hand: its keys, its HELLO, its reveal. */
function newPhone(qrText: string, timer: { nowMs(): number }) {
  const qr: LinkQr = decodeLinkQr(qrText, Math.floor(timer.nowMs() / 60_000), () => false);
  const auth = linkRelayAuth(qr);
  const eph = drawLinkEphemeral();
  const ed = core.ed25519KeyPairFromSeed(new Uint8Array(32).fill(0x41));
  const fields: LinkHelloFields = {
    suite: qr.suite,
    deviceId: "android-aabbccddeeff00112233445566778899",
    ed25519Pub: ed.publicKey,
    x25519Pub: core.x25519PublicKey(new Uint8Array(32).fill(0x42)),
    mlkemPub: core.mlkem768PublicKeyFromSeed(new Uint8Array(64).fill(0x43)),
    ephX25519Pub: eph.x25519Pub,
    ephMlkemPub: eph.mlkemPub,
    platform: "android",
    displayName: "Pixel 8",
  };
  const nonceD = new Uint8Array(32).fill(0x44);
  const hello = encodeLinkHello(fields, linkCommit(qr.body, fields, nonceD));
  return {
    qr,
    auth,
    eph,
    fields,
    nonceD,
    hello,
    blob: (slot: 1 | 3 | 5, body: Uint8Array) => sealLinkSlot(linkSlotKey(qr, slot), body),
    open: (slot: 2 | 4, blob: Uint8Array) => openLinkSlot(linkSlotKey(qr, slot), blob),
  };
}

async function toQr(w: World) {
  const handle = offerLink(w.deps, s => w.states.push(s));
  await until(() => w.states.some(s => s.kind === "showing-qr"));
  const shown = w.states.find(s => s.kind === "showing-qr") as Extract<
    OfferState,
    { kind: "showing-qr" }
  >;
  return { handle, phone: newPhone(shown.qrText, w.timer), rv: w.relay.onlyRendezvous() };
}

/** Run the honest new phone up to the code entry; returns the transcript's code. */
async function toCodeEntry(w: World) {
  const { handle, phone, rv } = await toQr(w);
  w.relay.inject(rv, 1, phone.blob(1, phone.hello));
  await until(() => w.relay.slot(rv, 2) !== null);
  const nonceA = decodeLinkChallenge(phone.open(2, w.relay.slot(rv, 2)!)!);
  w.relay.inject(rv, 3, phone.blob(3, encodeLinkReveal(phone.nonceD)));
  await until(() => w.states.some(s => s.kind === "enter-code"));
  const t = linkTranscriptHash(phone.qr.body, phone.hello, nonceA, phone.nonceD);
  return { handle, phone, rv, t, code: linkCode(t) };
}

describe("offerLink", () => {
  it("asks for no token and opens nothing when a precondition refuses", async () => {
    const w = world({ preconditions: async () => "link-device-limit" });
    const end = await offerLink(w.deps, s => w.states.push(s)).done;
    expect(end).toEqual({ kind: "failed", reason: "link-device-limit", peerReason: null });
    expect(w.calls).not.toContain("token");
    expect(w.relay.rendezvous.size).toBe(0);
  });

  it("opens the rendezvous with the token, and the QR names no account", async () => {
    const w = world();
    const { phone } = await toQr(w);
    expect(w.relay.tokens).toHaveLength(1);
    expect(phone.qr.body.length).toBeLessThan(120);
  });

  it("writes no challenge for a HELLO that does not parse", async () => {
    // MUTATION: nonce_A drawn and written before the HELLO is decoded.
    const w = world();
    const { handle, phone, rv } = await toQr(w);
    w.relay.inject(rv, 1, phone.blob(1, new TextEncoder().encode("not a hello")));
    const end = await handle.done;
    expect(end).toMatchObject({ kind: "failed", reason: "link-hello-malformed" });
    expect(w.relay.slot(rv, 2)).toBeNull();
  });

  it("shows no code field when the reveal does not open the commit, and aborts", async () => {
    // MUTATION: the code entry shown on any reveal.
    const w = world();
    const { handle, phone, rv } = await toQr(w);
    w.relay.inject(rv, 1, phone.blob(1, phone.hello));
    await until(() => w.relay.slot(rv, 2) !== null);
    w.relay.inject(rv, 3, phone.blob(3, encodeLinkReveal(new Uint8Array(32).fill(0x99))));
    const end = await handle.done;
    expect(end).toMatchObject({ kind: "failed", reason: "link-commit-mismatch" });
    expect(w.states.some(s => s.kind === "enter-code")).toBe(false);
    const slot4 = decodeLinkSlot4(phone.open(4, w.relay.slot(rv, 4)!)!);
    expect(slot4).toEqual({ kind: "abort", reason: "link-commit-mismatch" });
  });

  it("writes nothing to slot 4 while the code is not typed", async () => {
    const w = world();
    const { rv, handle } = await toCodeEntry(w);
    w.timer.advance(1_000);
    await new Promise(r => setImmediate(r));
    expect(w.relay.slot(rv, 4)).toBeNull();
    expect(w.calls).not.toContain("readPhrase");
    handle.cancel();
    await handle.done;
  });

  it("one try: a wrong code ends the link, nothing is read, a second code is ignored", async () => {
    // MUTATION: a second try allowed.
    const w = world();
    const { handle, phone, rv, code } = await toCodeEntry(w);
    const wrong = code === "000000" ? "000001" : "000000";
    handle.submitCode(wrong);
    handle.submitCode(code);
    const end = await handle.done;
    expect(end).toMatchObject({ kind: "failed", reason: "link-code-mismatch" });
    expect(w.calls).not.toContain("stepUp");
    expect(w.calls).not.toContain("readPhrase");
    expect(decodeLinkSlot4(phone.open(4, w.relay.slot(rv, 4)!)!)).toEqual({
      kind: "abort",
      reason: "link-code-mismatch",
    });
  });

  it("a refused step-up sends nothing and reads nothing", async () => {
    // MUTATION: the grant sent before the step-up.
    const w = world({ stepUp: async () => false });
    const { handle, phone, rv, code } = await toCodeEntry(w);
    handle.submitCode(code);
    const end = await handle.done;
    expect(end).toMatchObject({ kind: "failed", reason: "link-step-up-refused" });
    expect(w.calls).not.toContain("readPhrase");
    expect(decodeLinkSlot4(phone.open(4, w.relay.slot(rv, 4)!)!)).toEqual({
      kind: "abort",
      reason: "link-step-up-refused",
    });
  });

  it("reads the phrase after the step-up, once, and seals it to the HELLO's key for this transcript", async () => {
    // MUTATION: the phrase read at screen open (before the step-up).
    const w = world();
    const { handle, phone, rv, code, t } = await toCodeEntry(w);
    expect(w.calls).toEqual(["admission", "token"]);
    handle.submitCode(code);
    await until(() => w.relay.slot(rv, 4) !== null);
    expect(w.calls).toEqual([
      "admission",
      "token",
      "stepUp",
      "recheck",
      "readPhrase",
      "onApproving",
    ]);
    const slot4 = decodeLinkSlot4(phone.open(4, w.relay.slot(rv, 4)!)!);
    if (slot4.kind !== "grant") throw new Error("no grant");
    const grant = openLinkGrant({ sealed: slot4.sealed, transcriptHash: t, key: phone.eph });
    expect(grant.phrase).toBe(PHRASE);
    expect(grant.headVersion).toBe(4);
    await handle.done;
  });

  it("asks the approval for exactly the device id and keys the HELLO named, and ends linked", async () => {
    const w = world();
    const { handle, phone, code } = await toCodeEntry(w);
    handle.submitCode(code);
    const end = await handle.done;
    expect(end).toEqual({ kind: "linked", displayName: "Pixel 8" });
    expect(w.approved).toHaveLength(1);
    expect(w.approved[0].deviceId).toBe(phone.fields.deviceId);
    expect(w.approved[0].ed25519Pub).toEqual(phone.fields.ed25519Pub);
    expect(w.approved[0].x25519Pub).toEqual(phone.fields.x25519Pub);
    expect(w.approved[0].mlkemPub).toEqual(phone.fields.mlkemPub);
  });

  it("arms the approving device, by the HELLO's id, before slot 4 is written", async () => {
    // MUTATION: armed only when `approve` runs, after slot 4 — D's join request raises the
    // security alert, and it reached this phone before the exception was armed.
    let armed: { deviceId: string; slot4WrittenYet: boolean } | null = null;
    let slot4Written = (): boolean => {
      throw new Error("armed before the rendezvous was known");
    };
    const w = world({
      onApproving: deviceId => {
        armed = { deviceId, slot4WrittenYet: slot4Written() };
      },
    });
    const { handle, phone, rv, code } = await toCodeEntry(w);
    slot4Written = () => w.relay.slot(rv, 4) !== null;
    handle.submitCode(code);
    await handle.done;
    expect(armed).toEqual({ deviceId: phone.fields.deviceId, slot4WrittenYet: false });
    expect(slot4Written()).toBe(true);
  });

  it("arms nothing when the link ends before the grant", async () => {
    // MUTATION: armed at the HELLO — a link left at the code would silence that device's alert.
    const w = world();
    const { handle } = await toCodeEntry(w);
    handle.cancel();
    await handle.done;
    expect(w.calls).not.toContain("onApproving");
  });

  it("an approval that finds another request ends by name, never as linked", async () => {
    const w = world({ approve: async () => "link-request-mismatch" });
    const { handle, code } = await toCodeEntry(w);
    handle.submitCode(code);
    expect(await handle.done).toEqual({
      kind: "failed",
      reason: "link-request-mismatch",
      peerReason: null,
    });
  });

  it("leaving before the grant aborts the link in slot 4", async () => {
    const w = world();
    const { handle, phone, rv } = await toCodeEntry(w);
    handle.cancel();
    await handle.done;
    expect(decodeLinkSlot4(phone.open(4, w.relay.slot(rv, 4)!)!).kind).toBe("abort");
    expect(w.calls).not.toContain("readPhrase");
  });

  it("names a second writer of its own slot: link-slot-taken", async () => {
    const w = world();
    const { handle, phone, rv } = await toQr(w);
    w.relay.inject(rv, 1, phone.blob(1, phone.hello));
    // Someone who saw the QR answers slot 2 first.
    w.relay.inject(rv, 2, sealLinkSlot(linkSlotKey(phone.qr, 2), new Uint8Array(10)));
    expect(await handle.done).toMatchObject({ kind: "failed", reason: "link-slot-taken" });
  });

  it("ends link-expired when the new phone never answers", async () => {
    const w = world();
    const { handle } = await toQr(w);
    expect(await handle.done).toMatchObject({ kind: "failed", reason: "link-expired" });
  });
});

describe("A names its own steps apart, never as the relay", () => {
  it("its own chain head unreadable: link-own-chain-unavailable, aborted by that name, no phrase read", async () => {
    // MUTATION: the step's throw left to the catch-all — drawn as link-relay-unavailable.
    const w = world({
      ownChain: async () => {
        throw new Error("this device no longer verifies its own chain");
      },
    });
    const { handle, phone, rv, code } = await toCodeEntry(w);
    handle.submitCode(code);
    expect(await handle.done).toEqual({
      kind: "failed",
      reason: "link-own-chain-unavailable",
      peerReason: null,
    });
    expect(w.calls).not.toContain("readPhrase");
    expect(decodeLinkSlot4(phone.open(4, w.relay.slot(rv, 4)!)!)).toEqual({
      kind: "abort",
      reason: "link-own-chain-unavailable",
    });
  });

  it("the phrase unreadable after the step-up: link-phrase-unreadable", async () => {
    const w = world({
      readPhrase: async () => {
        throw new Error("the keystore refused");
      },
    });
    const { handle, code } = await toCodeEntry(w);
    handle.submitCode(code);
    expect(await handle.done).toEqual({
      kind: "failed",
      reason: "link-phrase-unreadable",
      peerReason: null,
    });
  });

  it("a phrase the wallet does not hold keeps its own name", async () => {
    const { DeviceLinkError } = await import("@/data/crypto/v2/deviceLink");
    const w = world({
      readPhrase: async () => {
        throw new DeviceLinkError("link-no-phrase");
      },
    });
    const { handle, code } = await toCodeEntry(w);
    handle.submitCode(code);
    expect(await handle.done).toMatchObject({ kind: "failed", reason: "link-no-phrase" });
  });

  it("the approval's call failing: link-approval-failed, after the grant", async () => {
    const w = world({
      approve: async () => {
        throw new Error("the gateway answered 500");
      },
    });
    const { handle, rv, phone, code } = await toCodeEntry(w);
    handle.submitCode(code);
    expect(await handle.done).toEqual({
      kind: "failed",
      reason: "link-approval-failed",
      peerReason: null,
    });
    expect(decodeLinkSlot4(phone.open(4, w.relay.slot(rv, 4)!)!).kind).toBe("grant");
  });

  it("any other fault of this phone is its own, never the relay", async () => {
    const w = world({
      stepUp: async () => {
        throw new Error("the biometric prompt crashed");
      },
    });
    const { handle, code } = await toCodeEntry(w);
    handle.submitCode(code);
    expect(await handle.done).toEqual({
      kind: "failed",
      reason: "link-internal-error",
      peerReason: null,
    });
  });
});

describe("offerLink under React Native's AbortSignal (abort-signal-surface)", () => {
  // The machine makes its controllers with the global one: on a device that is
  // the `abort-controller` package's, whose signal has no `reason`.
  const NodeAbortController = globalThis.AbortController;
  beforeEach(() => {
    globalThis.AbortController = reactNativeAbortController();
  });
  afterEach(() => {
    globalThis.AbortController = NodeAbortController;
  });

  it("leaving at the code entry is still the owner leaving: slot 4 says link-cancelled", async () => {
    const w = world();
    const { handle, phone, rv } = await toCodeEntry(w);
    handle.cancel();
    // MUTATION: the reason read from `signal.reason` — undefined on this signal,
    // the cancel is a bare "aborted", and the link ends link-relay-unavailable.
    expect(await handle.done).toEqual({
      kind: "failed",
      reason: "link-peer-aborted",
      peerReason: null,
    });
    expect(decodeLinkSlot4(phone.open(4, w.relay.slot(rv, 4)!)!)).toEqual({
      kind: "abort",
      reason: "link-cancelled",
    });
  });

  it("a relay call in flight is ended by the owner leaving, not left to its own budget", async () => {
    const w = world();
    let inFlight = 0;
    const get = w.relay.get.bind(w.relay);
    // After the QR is shown, every poll hangs until its signal aborts.
    let hang = false;
    w.relay.get = input =>
      hang
        ? new Promise((_resolve, reject) => {
            inFlight++;
            const signal = input.signal;
            if (!signal) return; // never settles: the link could not be left
            signal.addEventListener("abort", () => reject(linkAbortReason(signal)));
          })
        : get(input);
    const { handle } = await toQr(w);
    hang = true;
    await until(() => inFlight > 0);
    handle.cancel();
    // MUTATION: the poll's relay.get called without the link's signal — it
    // never settles and `done` never resolves.
    expect(await handle.done).toEqual({
      kind: "failed",
      reason: "link-peer-aborted",
      peerReason: null,
    });
  });
});

describe("No grant unless the join can go through", () => {
  it.each(["link-join-quota", "link-join-pending"] as const)(
    "%s before the QR: no token, no rendezvous",
    async reason => {
      // MUTATION: the admission not asked before the token — a QR for a join that will be refused.
      const w = world({ joinAdmission: async () => ({ reason, retryAtMs: null }) });
      const end = await offerLink(w.deps, s => w.states.push(s)).done;
      expect(end).toEqual({ kind: "failed", reason, peerReason: null });
      expect(w.calls).not.toContain("token");
      expect(w.relay.rendezvous.size).toBe(0);
      expect(w.states.some(s => s.kind === "showing-qr")).toBe(false);
    },
  );

  it("the quota's time reaches the failed state", async () => {
    const w = world({
      joinAdmission: async () => ({ reason: "link-join-quota", retryAtMs: 1_800_000_000_000 }),
    });
    expect(await offerLink(w.deps, s => w.states.push(s)).done).toEqual({
      kind: "failed",
      reason: "link-join-quota",
      peerReason: null,
      retryAtMs: 1_800_000_000_000,
    });
  });

  it("an admission that cannot be read before the QR is link-admission-unavailable, never a pass", async () => {
    const w = world({
      joinAdmission: async () => {
        throw new Error("device.join-list answered without `admission`");
      },
    });
    expect(await offerLink(w.deps, s => w.states.push(s)).done).toEqual({
      kind: "failed",
      reason: "link-admission-unavailable",
      peerReason: null,
    });
    expect(w.calls).not.toContain("token");
  });

  it.each([
    "link-join-quota",
    "link-join-pending",
    "link-not-member",
    "link-device-limit",
  ] as const)(
    "%s at the check before the grant: aborted by that reason, no phrase read, nothing sealed",
    async reason => {
      // MUTATION: the check run after readPhrase — the phrase read for a join that will be refused.
      const w = world({ recheckBeforeGrant: async () => ({ reason, retryAtMs: null }) });
      const { handle, phone, rv, code } = await toCodeEntry(w);
      handle.submitCode(code);
      expect(await handle.done).toEqual({ kind: "failed", reason, peerReason: null });
      expect(w.calls).toContain("stepUp");
      expect(w.calls).not.toContain("readPhrase");
      expect(decodeLinkSlot4(phone.open(4, w.relay.slot(rv, 4)!)!)).toEqual({
        kind: "abort",
        reason,
      });
      expect(w.approved).toHaveLength(0);
    },
  );

  it("the check before the grant failing: link-admission-unavailable, aborted by that name, no phrase read", async () => {
    const w = world({
      recheckBeforeGrant: async () => {
        throw new Error("the gateway answered 503");
      },
    });
    const { handle, phone, rv, code } = await toCodeEntry(w);
    handle.submitCode(code);
    expect(await handle.done).toEqual({
      kind: "failed",
      reason: "link-admission-unavailable",
      peerReason: null,
    });
    expect(w.calls).not.toContain("readPhrase");
    expect(decodeLinkSlot4(phone.open(4, w.relay.slot(rv, 4)!)!)).toEqual({
      kind: "abort",
      reason: "link-admission-unavailable",
    });
  });

  it("the check comes after the step-up: a refused step-up asks nothing of the network", async () => {
    const w = world({ stepUp: async () => false });
    const { handle, code } = await toCodeEntry(w);
    handle.submitCode(code);
    await handle.done;
    expect(w.calls).not.toContain("recheck");
  });
});

describe("joinAdmissionOf: device.join-list's admission", () => {
  const rpcOf = (admission: unknown) => ({
    invoke: (async () => ({ requests: [], answered: [], admission })) as never,
  });

  it("an open request is link-join-pending, ahead of the quota (the server's own order)", async () => {
    const a = { requests_today: 3, request_limit: 3, others_open: true, next_slot_at_ms: 9 };
    expect(await joinAdmissionOf({ rpc: rpcOf(a) })).toEqual({
      reason: "link-join-pending",
      retryAtMs: null,
    });
  });

  it("the limit reached is link-join-quota with when the next slot frees", async () => {
    const a = { requests_today: 3, request_limit: 3, others_open: false, next_slot_at_ms: 9 };
    expect(await joinAdmissionOf({ rpc: rpcOf(a) })).toEqual({
      reason: "link-join-quota",
      retryAtMs: 9,
    });
  });

  it("under the limit with nothing open is a pass", async () => {
    const a = { requests_today: 2, request_limit: 3, others_open: false, next_slot_at_ms: null };
    expect(await joinAdmissionOf({ rpc: rpcOf(a) })).toBeNull();
  });

  it("an answer without admission, or of another shape, throws: an unknown state is no pass", async () => {
    await expect(joinAdmissionOf({ rpc: rpcOf(undefined) })).rejects.toThrow(/without `admission`/);
    await expect(
      joinAdmissionOf({
        rpc: rpcOf({ requests_today: "3", request_limit: 3, others_open: false }),
      }),
    ).rejects.toThrow(/another shape/);
  });
});

describe("the new reasons are named, decoded and told", () => {
  const NEW = ["link-join-quota", "link-join-pending", "link-admission-unavailable"] as const;

  it("each is a reason D decodes from an abort slot", () => {
    for (const r of NEW) expect(isDeviceLinkReason(r)).toBe(true);
  });

  it("each has its own registered support code, on both phones", () => {
    const codes = new Set<string>();
    for (const r of NEW) {
      for (const side of ["existing", "new"] as const) {
        const own = deviceLinkProblem(r, null, side);
        const peer = deviceLinkProblem("link-peer-aborted", r, side);
        expect(ERROR_CODES[own.code]).toBeDefined();
        expect(peer.code).toBe(own.code);
        codes.add(own.code);
      }
    }
    expect(codes.size).toBe(NEW.length);
  });

  it("the quota names the time on the existing phone, tomorrow on the new one", () => {
    const now = new Date(2026, 10, 22, 9, 0).getTime();
    const later = new Date(2026, 10, 22, 14, 30).getTime();
    const nextDay = new Date(2026, 10, 23, 8, 5).getTime();
    expect(deviceLinkProblem("link-join-quota", null, "existing", later, now).message).toMatch(
      /up to 3 devices a day\. Try again after 14:30\.$/,
    );
    expect(deviceLinkProblem("link-join-quota", null, "existing", nextDay, now).message).toMatch(
      /Try again tomorrow after 08:05\.$/,
    );
    expect(deviceLinkProblem("link-peer-aborted", "link-join-quota", "new").message).toMatch(
      /Try again tomorrow\.$/,
    );
  });

  it("the backstop on the existing phone tells of no request to approve; the new phone's unavailable check is the other phone's", () => {
    expect(
      deviceLinkProblem("link-peer-aborted", "link-approval-interrupted", "existing").message,
    ).toBe("The new phone couldn't ask to join your account. Nothing more was sent. Start again.");
    expect(
      deviceLinkProblem("link-peer-aborted", "link-admission-unavailable", "new").message,
    ).toBe(
      "Your other phone couldn't check your account with the network. Nothing was sent. Start again.",
    );
  });
});

describe("The day's link codes used are told as that, never as a connection problem", () => {
  it.each(["link-tokens-spent", "link-tokens-spent-account"] as const)(
    "%s from the token step: failed by that reason, with when the next day starts, no rendezvous",
    async reason => {
      // MUTATION: the named refusal flattened — a used day is told as a connection problem.
      const w = world({
        takeToken: async () => {
          throw new LinkRefusedError({ reason, retryAtMs: 1_800_000_000_000 });
        },
      });
      expect(await offerLink(w.deps, s => w.states.push(s)).done).toEqual({
        kind: "failed",
        reason,
        peerReason: null,
        retryAtMs: 1_800_000_000_000,
      });
      expect(w.relay.rendezvous.size).toBe(0);
      expect(w.states.some(s => s.kind === "showing-qr")).toBe(false);
    },
  );

  it("any other token failure is link-token-unavailable", async () => {
    const w = world({
      takeToken: async () => {
        throw new Error("the issuance's proof did not verify");
      },
    });
    expect(await offerLink(w.deps, s => w.states.push(s)).done).toEqual({
      kind: "failed",
      reason: "link-token-unavailable",
      peerReason: null,
    });
  });

  it("each is a reason, with its own registered code and the time on this phone's clock", () => {
    const now = new Date(2026, 11, 30, 9, 0).getTime();
    const later = new Date(2026, 11, 30, 14, 30).getTime();
    const nextDay = new Date(2026, 11, 31, 2, 0).getTime();
    const own = deviceLinkProblem("link-tokens-spent", null, "existing", later, now);
    const account = deviceLinkProblem("link-tokens-spent-account", null, "existing", nextDay, now);
    expect(isDeviceLinkReason("link-tokens-spent")).toBe(true);
    expect(isDeviceLinkReason("link-tokens-spent-account")).toBe(true);
    expect(own).toMatchObject({ code: "LNK-041", retryable: false });
    expect(account).toMatchObject({ code: "LNK-042", retryable: false });
    expect(ERROR_CODES["LNK-041"]).toBeDefined();
    expect(ERROR_CODES["LNK-042"]).toBeDefined();
    expect(own.message).toBe(
      "This phone has no link codes left for today. Try again after 14:30, or show the code on another of your phones.",
    );
    expect(account.message).toBe(
      "Your account has no link codes left for today. Try again tomorrow after 02:00.",
    );
    // No time known: "tomorrow".
    expect(deviceLinkProblem("link-tokens-spent", null, "existing", null, now).message).toMatch(
      /Try again tomorrow, or show the code on another of your phones\.$/,
    );
    // MUTATION: the old quota sentence kept — a connection failure told as five devices a day.
    expect(deviceLinkProblem("link-token-unavailable", null, "existing")).toMatchObject({
      code: "LNK-004",
      message: "Couldn't prepare a link code. Check your connection and try again.",
    });
  });

  it("the session maps the wallet's spent day to the two reasons, and nothing else to them", () => {
    const src = fs.readFileSync(
      path.join(__dirname, "..", "..", "src", "features", "deviceLink", "linkSessions.ts"),
      "utf8",
    );
    const take = src.slice(src.indexOf("async takeToken()"), src.indexOf("stepUp:"));
    // MUTATION: the bound read the other way round — this phone's day blamed on the account.
    expect(take).toMatch(
      /if \(err instanceof TokensExhaustedError\) \{\s*throw new LinkRefusedError\(\{\s*reason: err\.spent === "account" \? "link-tokens-spent-account" : "link-tokens-spent",\s*retryAtMs: err\.nextIssueAtMs,/,
    );
    expect(take).toMatch(/throw err;/);
  });
});
