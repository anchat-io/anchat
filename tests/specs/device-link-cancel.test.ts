/**
 * Leaving a link on the existing phone tells the new one at once: both machines
 * run against one in-memory relay and one clock, as two phones would.
 *
 * What it must hold, each with the mutation that breaks it:
 *   - A leaving an open link (the header back, the screen unmounted — one
 *     `cancel` of the machine) writes `link-cancelled` in slot 4, its own slot,
 *     and D ends at once with "The other phone cancelled."; A never says it;
 *   - the app going to the background ends nothing: the link goes on as it was;
 *   - a leave after the challenge waits up to 30 s for D's reveal, so D does not
 *     show its code to nobody; the phrase is never read for a link left;
 *   - D has no cancel: it never writes slot 4, and leaving writes nothing;
 *   - a slot-4 writer that is not A ends A's grant as link-slot-taken;
 *   - a phone that goes away without a word still ends at the link's life.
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
  encodeLinkAbort,
  encodeLinkHello,
  encodeLinkReveal,
  LINK_LIFE_MS,
  linkCode,
  linkCommit,
  linkSlotKey,
  linkTranscriptHash,
  openLinkSlot,
  sealLinkSlot,
  type LinkHelloFields,
  type LinkQr,
} from "@/data/crypto/v2/deviceLink";
import { generateDeviceKeys } from "@/data/crypto/v2/deviceIdentity";
import {
  offerLink,
  type OfferLinkDeps,
  type OfferState,
} from "@/core/use-cases/deviceLink/offerLink";
import {
  acceptLink,
  type AcceptLinkDeps,
  type AcceptState,
} from "@/core/use-cases/deviceLink/acceptLink";
import { linkAbortReason, LinkRelayTransientError } from "@/core/use-cases/deviceLink/linkRelay";
import { deviceLinkProblem, ERROR_CODES } from "@/shared/errorMessages";
import { relayDouble, until, virtualTimer, type RelayDouble } from "../helpers/linkRelayDouble";

beforeAll(() => runRngHealthCheck());

const PHRASE =
  "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about";
const CANCELLED = "The other phone cancelled. Start again.";

type Timer = ReturnType<typeof virtualTimer>;

function offerDeps(relay: RelayDouble, timer: Timer, calls: string[]): OfferLinkDeps {
  return {
    relay,
    timer,
    suite: CURRENT_SUITE.id,
    preconditions: async () => null,
    joinAdmission: async () => null,
    recheckBeforeGrant: async () => null,
    takeToken: async () => ({ e: 202611, t: "t", y: "y" }),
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
    approve: async () => "linked",
    onApproving: () => undefined,
    log: () => undefined,
  };
}

function acceptDeps(relay: RelayDouble, timer: Timer, calls: string[]): AcceptLinkDeps {
  return {
    relay,
    timer,
    isOtherQr: () => false,
    drawDevice: () => ({ deviceId: "android-0011223344556677", keys: generateDeviceKeys() }),
    drawEphemeral: drawLinkEphemeral,
    device: { platform: "android", displayName: "Pixel 8" },
    phraseValid: () => true,
    accountPublicKeyOf: async () => new Uint8Array(32),
    accountHeldHere: async () => false,
    importAndSignIn: async () => {
      calls.push("import");
    },
    verifyChain: async () => "ok",
    requestJoin: async () => "requested",
    awaitJoined: async () => "joined",
    eraseImport: async () => undefined,
    log: () => undefined,
  };
}

/** Both phones, the existing one showing its QR and the new one having scanned it. */
async function twoPhones(over: Partial<OfferLinkDeps> = {}) {
  const relay = relayDouble();
  const timer = virtualTimer();
  const calls: string[] = [];
  const offerStates: OfferState[] = [];
  const acceptStates: AcceptState[] = [];
  const existing = offerLink({ ...offerDeps(relay, timer, calls), ...over }, s =>
    offerStates.push(s),
  );
  await until(() => offerStates.some(s => s.kind === "showing-qr"));
  const qr = offerStates.find(s => s.kind === "showing-qr") as Extract<
    OfferState,
    { kind: "showing-qr" }
  >;
  const fresh = acceptLink(qr.qrText, acceptDeps(relay, timer, calls), s => acceptStates.push(s));
  return { relay, timer, calls, existing, fresh, offerStates, acceptStates };
}

/** Both phones at the code: the new one shows it, the existing one asks for it. */
async function atTheCode() {
  const p = await twoPhones();
  await until(
    () =>
      p.acceptStates.some(s => s.kind === "show-code") &&
      p.offerStates.some(s => s.kind === "enter-code"),
  );
  const shown = p.acceptStates.find(s => s.kind === "show-code") as Extract<
    AcceptState,
    { kind: "show-code" }
  >;
  return { ...p, code: shown.code, rv: p.relay.onlyRendezvous() };
}

/** The existing phone alone, the new one played by hand up to the code entry. */
async function existingAtTheCode(relay: RelayDouble = relayDouble()) {
  const timer = virtualTimer();
  const states: OfferState[] = [];
  const calls: string[] = [];
  const existing = offerLink(offerDeps(relay, timer, calls), s => states.push(s));
  await until(() => states.some(s => s.kind === "showing-qr"));
  const phone = handPlayedPhone(qrOf(states, timer));
  const rv = relay.onlyRendezvous();
  relay.inject(rv, 1, phone.blob(1, phone.hello));
  await until(() => relay.slot(rv, 2) !== null);
  const nonceA = decodeLinkChallenge(phone.open(2, relay.slot(rv, 2)!)!);
  relay.inject(rv, 3, phone.blob(3, encodeLinkReveal(phone.nonceD)));
  await until(() => states.some(s => s.kind === "enter-code"));
  const t = linkTranscriptHash(phone.qr.body, phone.hello, nonceA, phone.nonceD);
  return { relay, timer, states, calls, existing, phone, rv, code: linkCode(t) };
}

const read = (rel: string) => fs.readFileSync(path.join(__dirname, "../../src", rel), "utf8");

describe("Leaving the link on the existing phone", () => {
  it("at the code entry writes link-cancelled, and the new phone ends at once with the line", async () => {
    // MUTATION: the owner's leaving written as link-peer-aborted — the new phone says "stopped".
    const p = await atTheCode();
    const leftAt = p.timer.nowMs();
    expect(p.existing.cancel()).toBe(true);
    const end = await p.fresh.done;
    expect(end).toEqual({
      kind: "failed",
      reason: "link-peer-aborted",
      peerReason: "link-cancelled",
    });
    expect(p.timer.nowMs() - leftAt).toBeLessThan(5_000);
    expect(p.acceptStates[p.acceptStates.length - 1]).toEqual(end);
    if (end.kind !== "failed") throw new Error("not failed");
    expect(deviceLinkProblem(end.reason, end.peerReason, "new")).toEqual({
      message: CANCELLED,
      code: "LNK-040",
    });
    expect(ERROR_CODES["LNK-040"]).toBeDefined();
    expect(p.calls).not.toContain("readPhrase");
    expect(p.calls).not.toContain("import");
    await p.existing.done;
  });

  it("while the QR shows, after the challenge: the abort follows the reveal", async () => {
    // MUTATION: a leave before slot 3 writes nothing — the new phone shows its code to nobody.
    const relay = relayDouble();
    const timer = virtualTimer();
    const states: OfferState[] = [];
    const existing = offerLink(offerDeps(relay, timer, []), s => states.push(s));
    await until(() => states.some(s => s.kind === "showing-qr"));
    const phone = handPlayedPhone(qrOf(states, timer));
    const rv = relay.onlyRendezvous();
    relay.inject(rv, 1, phone.blob(1, phone.hello));
    await until(() => relay.slot(rv, 2) !== null);
    existing.cancel();
    // The new phone's reveal arrives after the owner left.
    relay.inject(rv, 3, phone.blob(3, encodeLinkReveal(phone.nonceD)));
    await existing.done;
    expect(states.some(s => s.kind === "enter-code")).toBe(false);
    expect(decodeLinkSlot4(phone.open(4, relay.slot(rv, 4)!)!)).toEqual({
      kind: "abort",
      reason: "link-cancelled",
    });
  });

  it("a leave during the challenge's put that landed still waits for the reveal", async () => {
    // MUTATION: the challenge marked only once its put answered — the put landed, its answer
    // was lost to the leave, D reveals, and D shows its code to nobody.
    const relay = relayDouble();
    const timer = virtualTimer();
    const states: OfferState[] = [];
    const put = relay.put.bind(relay);
    let landed = false;
    relay.put = async input => {
      if (input.slot !== 2) return put(input);
      await put(input);
      landed = true;
      // Its answer never comes back: the leave ends the call.
      return new Promise((_resolve, reject) => {
        input.signal?.addEventListener("abort", () => reject(linkAbortReason(input.signal!)));
      });
    };
    const existing = offerLink(offerDeps(relay, timer, []), s => states.push(s));
    await until(() => states.some(s => s.kind === "showing-qr"));
    const phone = handPlayedPhone(qrOf(states, timer));
    const rv = relay.onlyRendezvous();
    relay.inject(rv, 1, phone.blob(1, phone.hello));
    await until(() => landed);
    existing.cancel();
    relay.inject(rv, 3, phone.blob(3, encodeLinkReveal(phone.nonceD)));
    await existing.done;
    expect(decodeLinkSlot4(phone.open(4, relay.slot(rv, 4)!)!)).toEqual({
      kind: "abort",
      reason: "link-cancelled",
    });
  });

  it("the wait for a reveal that never comes gives up 30 s after the leave", async () => {
    // MUTATION: the bound computed at each poll — it moves with the clock and the wait runs
    // the whole link life.
    const relay = relayDouble();
    const timer = virtualTimer();
    const states: OfferState[] = [];
    const existing = offerLink(offerDeps(relay, timer, []), s => states.push(s));
    await until(() => states.some(s => s.kind === "showing-qr"));
    const phone = handPlayedPhone(qrOf(states, timer));
    const rv = relay.onlyRendezvous();
    relay.inject(rv, 1, phone.blob(1, phone.hello));
    await until(() => relay.slot(rv, 2) !== null);
    const leftAt = timer.nowMs();
    existing.cancel();
    await existing.done;
    const waited = timer.nowMs() - leftAt;
    expect(waited).toBeGreaterThanOrEqual(28_000);
    expect(waited).toBeLessThanOrEqual(31_000);
    expect(relay.slot(rv, 4)).toBeNull();
  });

  it("never reads the phrase for a link left while its own chain was read", async () => {
    // MUTATION: no check of the leave between the chain head and the phrase.
    let chainRead: (() => void) | null = null;
    const calls: string[] = [];
    const relay = relayDouble();
    const timer = virtualTimer();
    const states: OfferState[] = [];
    const base = offerDeps(relay, timer, calls);
    const existing = offerLink(
      {
        ...base,
        ownChain: () =>
          new Promise(resolve => {
            chainRead = () => void base.ownChain().then(resolve);
          }),
      },
      s => states.push(s),
    );
    await until(() => states.some(s => s.kind === "showing-qr"));
    const phone = handPlayedPhone(qrOf(states, timer));
    const rv = relay.onlyRendezvous();
    relay.inject(rv, 1, phone.blob(1, phone.hello));
    await until(() => relay.slot(rv, 2) !== null);
    const nonceA = decodeLinkChallenge(phone.open(2, relay.slot(rv, 2)!)!);
    relay.inject(rv, 3, phone.blob(3, encodeLinkReveal(phone.nonceD)));
    await until(() => states.some(s => s.kind === "enter-code"));
    existing.submitCode(
      linkCode(linkTranscriptHash(phone.qr.body, phone.hello, nonceA, phone.nonceD)),
    );
    await until(() => chainRead !== null);
    expect(existing.cancel()).toBe(true);
    chainRead!();
    await existing.done;
    expect(calls).not.toContain("readPhrase");
    expect(decodeLinkSlot4(phone.open(4, relay.slot(rv, 4)!)!)).toEqual({
      kind: "abort",
      reason: "link-cancelled",
    });
  });

  it("writes before the QR is answered nothing, and ends", async () => {
    const relay = relayDouble();
    const timer = virtualTimer();
    const states: OfferState[] = [];
    const existing = offerLink(offerDeps(relay, timer, []), s => states.push(s));
    await until(() => states.some(s => s.kind === "showing-qr"));
    existing.cancel();
    await existing.done;
    expect(relay.puts).toEqual([]);
  });

  it("an abort whose answer was lost is sent again as the same bytes, and still reaches D", async () => {
    // MUTATION: the abort sealed inside the retry — the second try is new bytes, refused as
    // slot_taken, and logged as not written while D reads it anyway; or worse, never lands.
    const p = await atTheCode();
    const put = p.relay.put.bind(p.relay);
    let lost = false;
    const refused: string[] = [];
    p.relay.put = async input => {
      if (input.slot === 4 && !lost) {
        lost = true;
        await put(input);
        throw new LinkRelayTransientError("the answer was lost");
      }
      try {
        return await put(input);
      } catch (err) {
        refused.push(String(err));
        throw err;
      }
    };
    p.existing.cancel();
    expect(await p.fresh.done).toMatchObject({ peerReason: "link-cancelled" });
    await p.existing.done;
    expect(lost).toBe(true);
    expect(refused).toEqual([]);
  });

  it("the header back and the screen's unmount leave through cancel, at once", () => {
    // MUTATION: the screen's unmount leaves the link running — D waits out the link life.
    const sessions = read("features/deviceLink/linkSessions.ts");
    expect(sessions).toMatch(
      /export function leaveLinkOffer\(\): void \{[^}]*if \(offer\?\.handle\.cancel\(\)\) \{\s*offer\.detach\(\);/,
    );
    // A session left before its grant writes no state after: none to show on reopening.
    expect(sessions).toMatch(/if \(live\) offerState\.set\(s\);/);
    const screen = read("features/deviceLink/screens/LinkDeviceScreen.tsx");
    // The header back leaves the screen; its unmount leaves the link.
    expect(screen).toMatch(/onBackPress=\{\(\) => router\.back\(\)\}/);
    expect(screen).toMatch(/return \(\) => leaveLinkOffer\(\);/);
  });
});

describe("The app going to the background ends nothing", () => {
  it("no listener of the app's state ends, cancels or restarts the link", () => {
    // MUTATION: the background ends the link (the step-up prompt puts the app there mid-link).
    const sessions = read("features/deviceLink/linkSessions.ts");
    const screen = read("features/deviceLink/screens/LinkDeviceScreen.tsx");
    for (const src of [sessions, screen]) {
      expect(src).not.toMatch(/AppState/);
      expect(src).not.toMatch(/ended_in_background/);
    }
    expect(sessions).not.toMatch(/offerState\.set\(\{ kind: "failed"/);
    // Only the owner leaving or a new link detaches a session; nothing else stops its states.
    expect(sessions.match(/\.detach\(\)/g)).toHaveLength(2);
  });

  it("a long pause at the code entry (the screen off) leaves the link where it was", async () => {
    // What the screen shows on return is the machine's state: still the code entry, and the
    // code still taken.
    const w = await existingAtTheCode();
    const before = w.states.length;
    w.timer.advance(2 * 60_000);
    for (let i = 0; i < 20; i++) await new Promise(r => setImmediate(r));
    expect(w.states.length).toBe(before);
    expect(w.states[w.states.length - 1].kind).toBe("enter-code");
    w.existing.submitCode(w.code);
    expect(await w.existing.done).toEqual({ kind: "linked", displayName: "Pixel 8" });
  });
});

describe("The new phone has no cancel", () => {
  it("leaving at its code writes nothing: slot 4 stays the existing phone's", async () => {
    // MUTATION: D writes an abort or a DONE when it leaves.
    const p = await atTheCode();
    const before = p.relay.puts.length;
    p.fresh.cancel();
    await p.fresh.done;
    expect(p.relay.puts.slice(before)).toEqual([]);
    expect(p.relay.slot(p.rv, 4)).toBeNull();
    p.existing.cancel();
    await p.existing.done;
  });

  it("its code has a Back that leaves this phone's link only", () => {
    // MUTATION: the code drawn alone — with the existing phone killed, no way out until the
    // link's life ends. The leave it calls writes nothing (the test above).
    const src = read("features/deviceLink/components/LinkAcceptStep.tsx");
    const showCode = src.slice(src.indexOf('state.kind === "show-code"'));
    const branch = showCode.slice(0, showCode.indexOf("} else if"));
    expect(branch).toMatch(
      /<TouchableOpacity\s+style=\{styles\.secondaryButton\}\s+onPress=\{back\}\s+activeOpacity=\{0\.8\}\s*>\s*<Text style=\{styles\.secondaryButtonText\}>Back<\/Text>/,
    );
    expect(src).toMatch(
      /const back = useCallback\(\(\) => \{\s*leaveLinkAccept\(\);\s*onBack\(\);/,
    );
  });

  it("connecting has the same Back: the other phone may go before it answers", () => {
    // MUTATION: "Connecting…" drawn alone — an existing phone gone before its challenge
    // leaves the new phone with no way out until the link's life ends.
    const src = read("features/deviceLink/components/LinkAcceptStep.tsx");
    const connecting = src.slice(src.indexOf('state.kind === "connecting"'));
    const branch = connecting.slice(0, connecting.indexOf("} else if"));
    expect(branch).toMatch(
      /<TouchableOpacity\s+style=\{styles\.secondaryButton\}\s+onPress=\{back\}\s+activeOpacity=\{0\.8\}\s*>\s*<Text style=\{styles\.secondaryButtonText\}>Back<\/Text>/,
    );
  });

  it("no screen of either phone says Cancel", () => {
    for (const rel of [
      "features/deviceLink/components/LinkAcceptStep.tsx",
      "features/deviceLink/screens/LinkDeviceScreen.tsx",
    ]) {
      expect(read(rel)).not.toMatch(/>\s*Cancel\s*</);
    }
  });
});

describe("A slot-4 writer that is not the existing phone", () => {
  it("does not end the code entry, and ends the grant as link-slot-taken", async () => {
    // MUTATION: a QR holder's abort read as the peer's — "cancelled" hides a second device.
    const w = await existingAtTheCode();
    // Someone who saw the QR writes a well-sealed abort into A's slot.
    w.relay.inject(
      w.rv,
      4,
      sealLinkSlot(linkSlotKey(w.phone.qr, 4), encodeLinkAbort("link-cancelled")),
    );
    for (let i = 0; i < 20; i++) await new Promise(r => setImmediate(r));
    expect(w.states.some(s => s.kind === "failed")).toBe(false);
    w.existing.submitCode(w.code);
    const end = await w.existing.done;
    expect(end).toEqual({ kind: "failed", reason: "link-slot-taken", peerReason: null });
    if (end.kind !== "failed") throw new Error("not failed");
    expect(deviceLinkProblem(end.reason, end.peerReason, "existing").code).toBe("LNK-011");
  });
});

describe("A phone that goes away without a word", () => {
  it("leaves the existing phone's code entry to end at the link's life", async () => {
    const w = await existingAtTheCode();
    for (let i = 0; i < 10; i++) await new Promise(r => setImmediate(r));
    expect(w.states.some(s => s.kind === "failed")).toBe(false);
    w.timer.advance(LINK_LIFE_MS);
    expect(await w.existing.done).toEqual({
      kind: "failed",
      reason: "link-expired",
      peerReason: null,
    });
  });

  it("leaves the new phone's code to end at the link's life", async () => {
    // MUTATION: the new phone ends early on its own, or never.
    const p = await atTheCode();
    const startedAt = p.timer.nowMs();
    // The existing phone is cut off: no write of its reaches the rendezvous.
    p.relay.put = async () => {
      throw new Error("cut off");
    };
    p.existing.cancel();
    expect(await p.fresh.done).toEqual({
      kind: "failed",
      reason: "link-expired",
      peerReason: null,
    });
    expect(p.timer.nowMs() - startedAt).toBeGreaterThanOrEqual(LINK_LIFE_MS - 2_000);
    await p.existing.done;
  });
});

describe("the cancelled line", () => {
  it("is LNK-040 on the new phone only; the existing phone never says it", () => {
    // MUTATION: the line mapped on both sides — a QR holder's slot-5 "link-cancelled" would make
    // the existing phone say the other phone cancelled.
    expect(deviceLinkProblem("link-peer-aborted", "link-cancelled", "new")).toEqual({
      message: CANCELLED,
      code: "LNK-040",
    });
    const existing = deviceLinkProblem("link-peer-aborted", "link-cancelled", "existing");
    expect(existing.code).toBe("LNK-018");
    expect(existing.message).not.toBe(CANCELLED);
    expect(deviceLinkProblem("link-cancelled", null, "existing").message).not.toBe(CANCELLED);
    expect(deviceLinkProblem("link-peer-aborted", null, "new").code).toBe("LNK-018");
  });
});

function qrOf(states: OfferState[], timer: Timer): LinkQr & { text: string } {
  const shown = states.find(s => s.kind === "showing-qr") as Extract<
    OfferState,
    { kind: "showing-qr" }
  >;
  const qr = decodeLinkQr(shown.qrText, Math.floor(timer.nowMs() / 60_000), () => false);
  return { ...qr, text: shown.qrText };
}

/** The new phone, played by hand: its HELLO and its reveal. */
function handPlayedPhone(qr: LinkQr) {
  const eph = drawLinkEphemeral();
  const fields: LinkHelloFields = {
    suite: qr.suite,
    deviceId: "android-aabbccddeeff00112233445566778899",
    ed25519Pub: core.ed25519KeyPairFromSeed(new Uint8Array(32).fill(0x41)).publicKey,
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
    nonceD,
    hello,
    blob: (slot: 1 | 3, body: Uint8Array) => sealLinkSlot(linkSlotKey(qr, slot), body),
    open: (slot: 2 | 4, blob: Uint8Array) => openLinkSlot(linkSlotKey(qr, slot), blob),
  };
}
