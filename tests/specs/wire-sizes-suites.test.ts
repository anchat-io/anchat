/**
 * V10: the wire sizes PER SUITE, and every limit derived
 * from them.
 *
 * The control size, the sealed ratchet header and the sealed handshake front are
 * facts of a cipher suite: `wireSizes.json` maps each suite a supported build
 * seals to its sizes, and `scripts/wire-sizes-codegen.mjs` writes them, and the
 * limits taken at the largest suite, for the functions (`wiresizes_gen.go`) and
 * the client (`wireSizes.gen.ts`). Suite 2's header is 366 bytes against suite
 * 1's 2438, its handshake front 2 bytes more — so the limits, taken at the largest
 * envelope any suite gives, are suite 1's and did not move.
 *
 * RULE FOR THIS FILE: every assertion traces to a stated wire size, and each
 * MUTATION line names what its removal breaks. The Go side holds the same
 * (`TestWireSizes_perSuiteFactsAndTheLimitsAtTheLargestSuite`).
 */
import { padmeLength } from "@/data/crypto/v2/padding";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  DEPOSIT_CLASS_BYTES,
  LARGEST_ENVELOPE,
  MAX_CONTROL_BYTES,
  MAX_CONTROL_ENVELOPE_BASE64,
  MESSAGE_CIPHERTEXT_MAX_BYTES,
  WIRE_AEAD_OVERHEAD_BYTES,
  WIRE_CONTROL_BYTES,
  WIRE_ENVELOPE_FRAMING_BYTES,
  WIRE_SEALED_CONFIRMATION_BYTES,
  WIRE_SEALED_HANDSHAKE_BYTES,
  WIRE_SEALED_HEADER_BYTES,
} from "@/data/crypto/v2/wireSizes.gen";

const ROOT = path.join(__dirname, "..", "..");
const repoFile = (...parts: string[]) => fs.readFileSync(path.join(ROOT, ...parts), "utf8");

/** framing + handshake + (framing + header + content + tag): a first message to a device. */
const envelope = (suite: 1 | 2, content: number) =>
  WIRE_ENVELOPE_FRAMING_BYTES +
  WIRE_SEALED_HANDSHAKE_BYTES[suite] +
  (WIRE_ENVELOPE_FRAMING_BYTES +
    WIRE_SEALED_HEADER_BYTES[suite] +
    content +
    WIRE_AEAD_OVERHEAD_BYTES);

describe("the facts of each suite", () => {
  it("suite 2's sealed header, field by field", () => {
    const plaintext =
      1 + // version = 3
      1 + // suite = 2
      (4 + 32) + // ratchet key: u32be(32) ∥ X25519
      8 + // PN, N
      4 + // mix_epoch
      4 + // pq_epoch
      1 + // pq_kind
      1 + // reserved
      2 + // pq_index
      (4 + 192) + // chunk: u32be(192) ∥ 192 bytes
      72; // sender device id and its pad, as suite 1
    expect(plaintext).toBe(326);
    // MUTATION: a header fact that is not the layout — the mailbox would bound
    // envelopes that do not exist, or refuse ones that do, the day suite 2 is sealed.
    expect(WIRE_SEALED_HEADER_BYTES[2]).toBe(24 + plaintext + 16);
    expect(WIRE_SEALED_HEADER_BYTES[1] - WIRE_SEALED_HEADER_BYTES[2]).toBe(2072);
  });

  it("suite 2's handshake front is suite 1's and the initiator's accepted set", () => {
    // PqxdhWire version 3 is version 2 with a u16 after the flags.
    expect(WIRE_SEALED_HANDSHAKE_BYTES[2]).toBe(WIRE_SEALED_HANDSHAKE_BYTES[1] + 2);
  });

  it("suite 2's control size is its own: 1408, a Padmé fixed point", () => {
    // The payloads are the same objects; the size is the suite's, set so a control
    // with its handshake and certificate is one 8192 deposit class.
    // MUTATION: 2048 — a handshake-carrying control is two classes (`deposit-size-class`).
    expect(WIRE_CONTROL_BYTES).toEqual({ 1: 2048, 2: 1408 });
    expect(padmeLength(WIRE_CONTROL_BYTES[2])).toBe(WIRE_CONTROL_BYTES[2]);
  });

  it("the functions and the client read one set of numbers", () => {
    const go = repoFile("serverless", "oramahost", "wiresizes_gen.go");
    const goConst = (name: string) => Number(new RegExp(`\\b${name}\\s*=\\s*(\\d+)`).exec(go)![1]);
    for (const suite of [1, 2] as const) {
      expect(goConst(`WireControlBytesSuite${suite}`)).toBe(WIRE_CONTROL_BYTES[suite]);
      expect(goConst(`WireSealedHeaderBytesSuite${suite}`)).toBe(WIRE_SEALED_HEADER_BYTES[suite]);
      expect(goConst(`WireSealedHandshakeBytesSuite${suite}`)).toBe(
        WIRE_SEALED_HANDSHAKE_BYTES[suite],
      );
    }
  });
});

describe("every limit is taken at the largest suite, so none moved while suite 1 is sealed", () => {
  it("the largest envelope is suite 1's; suite 2's is smaller", () => {
    const control = (s: 1 | 2) => envelope(s, WIRE_CONTROL_BYTES[s]);
    // MUTATION: the limit taken at suite 2's sizes (the last in the map, or the
    // smallest) — the mailbox would refuse suite 1's handshake-carrying envelopes.
    expect(LARGEST_ENVELOPE).toBe(control(1));
    // Suite 2's header is 2072 smaller, its front 2 larger, its control 640 smaller.
    expect(control(1) - control(2)).toBe(2072 - 2 + (2048 - 1408));
    expect(MAX_CONTROL_BYTES).toBe(Math.max(WIRE_CONTROL_BYTES[1], WIRE_CONTROL_BYTES[2]));
    expect(MAX_CONTROL_ENVELOPE_BASE64).toBe(4 * Math.ceil(LARGEST_ENVELOPE / 3));
    // The numbers the functions refused at before suite 2 had facts.
    expect({ LARGEST_ENVELOPE, MAX_CONTROL_ENVELOPE_BASE64, MESSAGE_CIPHERTEXT_MAX_BYTES }).toEqual(
      {
        LARGEST_ENVELOPE: 9567,
        MAX_CONTROL_ENVELOPE_BASE64: 12756,
        MESSAGE_CIPHERTEXT_MAX_BYTES: 838776,
      },
    );
  });

  it("a confirmation envelope is under the largest in both suites", () => {
    for (const s of [1, 2] as const) {
      const confirm =
        WIRE_ENVELOPE_FRAMING_BYTES +
        WIRE_SEALED_CONFIRMATION_BYTES +
        (WIRE_ENVELOPE_FRAMING_BYTES +
          WIRE_SEALED_HEADER_BYTES[s] +
          WIRE_CONTROL_BYTES[s] +
          WIRE_AEAD_OVERHEAD_BYTES);
      expect(confirm).toBeLessThan(LARGEST_ENVELOPE);
    }
  });
});

describe("the generator refuses suite facts it cannot bound", () => {
  const facts = JSON.parse(repoFile("src", "data", "crypto", "v2", "wireSizes.json")) as Record<
    string,
    unknown
  >;

  /** Run the generator over a copy of the facts with `edit` applied; its exit code and stderr. */
  function generate(edit: (f: Record<string, unknown>) => void) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wire-sizes-"));
    try {
      const copy = JSON.parse(JSON.stringify(facts)) as Record<string, unknown>;
      edit(copy);
      for (const d of [
        ["src", "data", "crypto", "v2"],
        ["serverless", "oramahost"],
        ["native", "crypto-core", "src"],
        ["scripts", "wasm-db-harness"],
      ]) {
        fs.mkdirSync(path.join(dir, ...d), { recursive: true });
      }
      fs.writeFileSync(
        path.join(dir, "src", "data", "crypto", "v2", "wireSizes.json"),
        JSON.stringify(copy),
      );
      const r = spawnSync(
        process.execPath,
        [path.join(ROOT, "scripts", "wire-sizes-codegen.mjs"), "--root", dir],
        { encoding: "utf8" },
      );
      const read = (...p: string[]) =>
        r.status === 0 ? fs.readFileSync(path.join(dir, ...p), "utf8") : "";
      return {
        status: r.status,
        stderr: r.stderr,
        ts: read("src", "data", "crypto", "v2", "wireSizes.gen.ts"),
        rust: read("native", "crypto-core", "src", "wire_sizes_gen.rs"),
        harness: read("scripts", "wasm-db-harness", "wiresizes_gen.go"),
      };
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }

  it("writes the committed files from the committed facts", () => {
    const { status, ts, rust, harness } = generate(() => undefined);
    expect(status).toBe(0);
    expect(ts).toBe(repoFile("src", "data", "crypto", "v2", "wireSizes.gen.ts"));
    // The native core's deposit class and the harness's are the same number, generated:
    // no hand-copied class is left to drift from it (the iOS NSE opens deposits in the core).
    expect(rust).toBe(repoFile("native", "crypto-core", "src", "wire_sizes_gen.rs"));
    expect(harness).toBe(repoFile("scripts", "wasm-db-harness", "wiresizes_gen.go"));
    expect(rust).toContain(`DEPOSIT_CLASS_BYTES: usize = ${DEPOSIT_CLASS_BYTES};`);
    expect(harness).toContain(`const depositClassBytes = ${DEPOSIT_CLASS_BYTES}`);
  });

  it("refuses a suite with a control size and no header size", () => {
    // MUTATION: the maps not held to one set of suites — a suite whose envelope
    // nobody bounds would be sealed under limits taken without it.
    const r = generate(f => {
      f.sealedHeaderBytes = { 1: 2438 };
    });
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("every suite fact names the same suites");
  });

  it("refuses a suite fact written as one number (the shape before suite 2)", () => {
    const r = generate(f => {
      f.sealedHandshakeBytes = 5055;
    });
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('"sealedHandshakeBytes" must map each cipher suite id');
  });

  it("refuses a suite that is not a byte above zero", () => {
    const r = generate(f => {
      for (const k of ["controlBytes", "sealedHeaderBytes", "sealedHandshakeBytes"]) {
        (f[k] as Record<string, number>)["256"] = 2048;
      }
    });
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("a suite is a byte above 0");
  });

  it("takes every limit at the largest suite: a larger suite moves them, a smaller one does not", () => {
    const larger = generate(f => {
      (f.sealedHeaderBytes as Record<string, number>)["2"] = 4000;
    });
    expect(larger.status).toBe(0);
    // Suite 2's envelope with a 4000-byte header, its own front and its own control size.
    expect(larger.ts).toContain(
      `LARGEST_ENVELOPE = ${LARGEST_ENVELOPE + (4000 - 2438) + 2 - (2048 - 1408)}`,
    );
    const smaller = generate(f => {
      (f.sealedHeaderBytes as Record<string, number>)["2"] = 300;
    });
    expect(smaller.ts).toContain(`LARGEST_ENVELOPE = ${LARGEST_ENVELOPE};`);
  });
});
