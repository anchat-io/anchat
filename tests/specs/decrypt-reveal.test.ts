/**
 * The decrypt reveal. Keyed on `decrypt_pending` going true →
 * false (a key arrived) and on nothing else: never `decrypt_locked` (the phone
 * unlocking opens a whole window at once), never a row's first render, at most
 * a few at a time. Node, no JSX: the rules are a plain module, the bubble is
 * read as source.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import {
  MAX_CONCURRENT_REVEALS,
  REVEAL_MAX_CHARS,
  RevealSlots,
  SCRAMBLE_GLYPHS,
  revealFits,
  revealsOnChange,
  scrambleFrame,
} from "@/ui/MessageBubble/decryptReveal";

const ROOT = path.join(__dirname, "..", "..");
const read = (rel: string) => fs.readFileSync(path.join(ROOT, rel), "utf8");

describe("I-6: the reveal keys on decrypt_pending only", () => {
  it("reveals only on true → false", () => {
    expect(revealsOnChange(true, false)).toBe(true);
    // MUTATION: `!pending` alone — every opened row would reveal on each render.
    expect(revealsOnChange(false, false)).toBe(false);
    expect(revealsOnChange(false, true)).toBe(false);
    expect(revealsOnChange(true, true)).toBe(false);
  });

  it("the bubble passes decrypt_pending alone, and never decrypt_locked", () => {
    const bubble = read("src/ui/MessageBubble/MessageBubble.tsx");
    const calls = bubble.match(/useDecryptReveal\(.*\);/g) ?? [];
    expect(calls).toEqual(["useDecryptReveal(Boolean((message as any).decrypt_pending));"]);
    // MUTATION: the reveal keyed on isDecryptPending (which folds decrypt_locked in).
    expect(bubble).not.toMatch(/useDecryptReveal\([^)]*(decrypt_locked|isDecryptPending)/);
    // The skeleton's own literal is unchanged (history-locked-render holds it too).
    expect(bubble).toMatch(
      /const isDecryptPending =\s*\(message as any\)\.decrypt_pending \|\| \(message as any\)\.decrypt_locked === true;/,
    );
  });

  it("the hook is called above the early return, and the bubble takes no useInfra()", () => {
    const bubble = read("src/ui/MessageBubble/MessageBubble.tsx");
    const hook = bubble.indexOf("useDecryptReveal(");
    const earlyReturn = bubble.indexOf("    hasDecryptError ||\n    isDecryptPending ||");
    expect(hook).toBeGreaterThan(0);
    expect(earlyReturn).toBeGreaterThan(0);
    // MUTATION: the call moved below — a Rules of Hooks crash when a key arrives.
    expect(hook).toBeLessThan(earlyReturn);
    // One store subscription per row is what the bubble's comment rules out.
    expect(bubble).not.toMatch(/import[^;]*\buseInfra\b[^;]*;/);
    expect(bubble).not.toMatch(/=\s*useInfra\(/);
  });

  it("the hook holds the previous value in a ref seeded with the first render's own", () => {
    const src = read("src/ui/MessageBubble/useDecryptReveal.ts");
    // Seeded with the current value: a row that mounts already open never reveals.
    expect(src).toMatch(/const wasPending = useRef\(decryptPending\);/);
    expect(src).toMatch(/revealsOnChange\(was, decryptPending\)/);
    expect(src).toMatch(/revealSlots\.take\(\)/);
    expect(src).not.toMatch(/decrypt_locked/);
  });

  it("caps the reveals playing at once", () => {
    const slots = new RevealSlots(MAX_CONCURRENT_REVEALS);
    for (let i = 0; i < MAX_CONCURRENT_REVEALS; i++) expect(slots.take()).toBe(true);
    // A backlog opened by one key: the rest simply appear.
    expect(slots.take()).toBe(false);
    slots.give();
    expect(slots.take()).toBe(true);
    expect(slots.active).toBe(MAX_CONCURRENT_REVEALS);
    const empty = new RevealSlots(1);
    expect(() => empty.give()).toThrow(/no slot is taken/);
  });

  it("scrambles every unsettled character but keeps whitespace, and ends on the text", () => {
    const text = "The keys are rotated";
    const zero = () => 0;
    const first = scrambleFrame(text, 0, zero);
    expect(first).toHaveLength(text.length);
    expect(first.split("").filter(c => c === " ")).toHaveLength(3);
    expect(first.replace(/ /g, "")).toMatch(new RegExp(`^[${SCRAMBLE_GLYPHS[0]}]+$`));
    const half = scrambleFrame(text, 0.5, zero);
    expect(half.slice(0, 10)).toBe(text.slice(0, 10));
    expect(scrambleFrame(text, 1)).toBe(text);
    // An emoji is one character, not two halves.
    expect(Array.from(scrambleFrame("ok 👍", 0, zero))).toHaveLength(4);
  });

  it("a long text appears without a reveal", () => {
    expect(revealFits("hi")).toBe(true);
    expect(revealFits("")).toBe(false);
    expect(revealFits("x".repeat(REVEAL_MAX_CHARS + 1))).toBe(false);
  });
});
