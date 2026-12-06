/**
 * The randomness of a vector run, drawn from one place and written down.
 *
 * The handshake and the ratchet draw randomness at exactly two choke points of
 * the native core's TS binding (`@/data/crypto/core`): `randomBytes` (the
 * 24-byte nonces of a sealed header and of a sealed key confirmation) and
 * `mlkem768Encapsulate` (the 32 bytes `m` of every encapsulation, which the
 * core also exposes as `mlkem768EncapsulateDerand`). A vector spec replaces
 * those two, and nothing else, through `jest.mock("@/data/crypto/core", ...)`
 * with `vectorCore()`; the code under test runs unchanged.
 *
 * Three modes:
 *   - off       the real core answers (every other spec of the suite).
 *   - generate  each draw is derived from `label` and its position, and
 *               written to `log`: the file's `draws` are recorded here.
 *   - replay    the draws come from a recorded list, in order. A draw of
 *               another kind or length, one more than recorded, or one fewer
 *               consumed than recorded, is an error: the ORDER and SIZE of the
 *               draws are part of what the vectors pin.
 */
export interface Draw {
  kind: "mlkem_m" | "nonce24";
  hex: string;
}

type Mode = "off" | "generate" | "replay";

const hex = (b: Uint8Array) => Array.from(b, x => x.toString(16).padStart(2, "0")).join("");
const unhex = (h: string) => Uint8Array.from(h.match(/../g) ?? [], b => parseInt(b, 16));

class VectorRng {
  mode: Mode = "off";
  log: Draw[] = [];
  private label = "";
  private queue: Draw[] = [];
  private position = 0;

  generate(label: string): void {
    this.mode = "generate";
    this.label = label;
    this.position = 0;
    this.log = [];
  }

  replay(draws: ReadonlyArray<Draw>): void {
    this.mode = "replay";
    this.queue = [...draws];
    this.position = 0;
    this.log = [];
  }

  /** Back to the real core; in replay, every recorded draw must have been used. */
  end(): Draw[] {
    if (this.mode === "replay" && this.queue.length !== 0) {
      throw new Error(`vectorRng: ${this.queue.length} recorded draw(s) were never drawn`);
    }
    const log = this.log;
    this.mode = "off";
    this.queue = [];
    this.log = [];
    return log;
  }

  take(
    kind: Draw["kind"],
    length: number,
    derive: (info: string, n: number) => Uint8Array,
  ): Uint8Array {
    if (this.mode === "replay") {
      const next = this.queue.shift();
      if (!next) throw new Error(`vectorRng: a ${kind} draw past the recorded list`);
      const bytes = unhex(next.hex);
      if (next.kind !== kind || bytes.length !== length) {
        throw new Error(
          `vectorRng: recorded ${next.kind}(${bytes.length}), the code drew ${kind}(${length})`,
        );
      }
      this.log.push(next);
      return bytes;
    }
    const bytes = derive(`anchat-vector-rng-v1|${this.label}|${this.position++}|${kind}`, length);
    this.log.push({ kind, hex: hex(bytes) });
    return bytes;
  }
}

export const vectorRng = new VectorRng();

/** The module factory for `jest.mock("@/data/crypto/core", ...)`. */
export function vectorCore(): Record<string, unknown> {
  const actual = jest.requireActual("@/data/crypto/core");
  return {
    ...actual,
    randomBytes: (length: number) =>
      vectorRng.mode === "off"
        ? actual.randomBytes(length)
        : vectorRng.take("nonce24", length, (info, n) =>
            actual.hkdfSha256(new Uint8Array(32), undefined, info, n),
          ),
    mlkem768Encapsulate: (publicKey: Uint8Array) =>
      vectorRng.mode === "off"
        ? actual.mlkem768Encapsulate(publicKey)
        : actual.mlkem768EncapsulateDerand(
            publicKey,
            vectorRng.take("mlkem_m", 32, (info, n) =>
              actual.hkdfSha256(new Uint8Array(32), undefined, info, n),
            ),
          ),
  };
}
