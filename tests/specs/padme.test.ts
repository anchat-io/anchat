/**
 * Padmé in TS: `src/data/crypto/v2/padme.ts` against
 * `tests/vectors/padme.json` (written by `serverless/oramahost/padme_test.go`,
 * read by Rust's `padme_vectors.rs` too), and the sealed size the core states
 * for each band's worst case: one function, three languages, one answer.
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import { PADME_FLOOR, padme } from "@/data/crypto/v2/padme";
import { sealedFileSize } from "@/data/crypto/core/files";

interface Band {
  e: number;
  worst_x: number;
  worst_padme: number;
  sealed_bytes_at_worst: number;
}
const vectors = JSON.parse(readFileSync(resolve(__dirname, "../vectors/padme.json"), "utf8")) as {
  pairs: Array<{ x: number; padme: number }>;
  overhead: Band[];
};

describe("Padmé is the vectors' function", () => {
  it("pads every pair as stated, and is idempotent", () => {
    expect(vectors.pairs.length).toBeGreaterThan(200);
    for (const { x, padme: p } of vectors.pairs) {
      expect([x, padme(x)]).toEqual([x, p]);
      expect(padme(p)).toBe(p);
    }
  });

  it("each band's worst case, and the core's sealed size of a file padded to it", () => {
    for (const band of vectors.overhead) {
      expect([band.e, padme(band.worst_x)]).toEqual([band.e, band.worst_padme]);
      // A file whose padded stream is P has L = P − 8 (P = padme(L + 8)).
      if (band.worst_padme >= 8) {
        expect([band.e, sealedFileSize(band.worst_padme - 8)]).toEqual([
          band.e,
          band.sealed_bytes_at_worst,
        ]);
      }
    }
  });

  it("has a 1 KiB floor: every length up to it is 1 KiB", () => {
    // MUTATION: the floor dropped — a short voice note's stored size names its length.
    for (const x of [0, 1, 8, 9, 100, 1000, 1023, 1024]) expect(padme(x)).toBe(PADME_FLOOR);
    expect(padme(1025)).toBe(1088);
    expect(padme(PADME_FLOOR)).toBe(PADME_FLOOR);
    // The core's size of an empty file: header 65, the floor, one tag.
    expect(sealedFileSize(0)).toBe(65 + PADME_FLOOR + 16);
  });

  it("is exact past 2^47, where Math.log2 rounds 2^k − 1 up", () => {
    // MUTATION: the exponent from Math.floor(Math.log2(x)) — 2^48 − 1 reads as E = 48.
    expect(padme(2 ** 48 - 1)).toBe(2 ** 48);
    expect(padme(2 ** 48)).toBe(2 ** 48);
    expect(() => padme(-1)).toThrow(RangeError);
  });
});
