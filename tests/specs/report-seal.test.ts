/**
 * A report, sealed on the phone to the operator's report key.
 *
 * The app seals with the Rust core (`seal_to_key`, through reportSeal.ts); the
 * operator opens with scripts/report-seal-lib.cjs, a second implementation over
 * @noble. Held here with a TEST seed, never a secret:
 *   - what the app seals, the operator's script opens, byte for byte;
 *   - every report is the same 2 MiB, whatever it holds;
 *   - a part moved to another report, reporter, target kind or place does not
 *     open; nor a report sealed to another key;
 *   - the pin the script writes is what the app reads (`reportKeyFor`), and no
 *     pin is "reports unavailable" by name, never a send in the clear;
 *   - a report that does not fit is refused by name ("Screenshots too large");
 *   - the constants are the server's (`oh.ReportSealParts`, `oh.ReportSealPartBytes`).
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { openWithKey } from "@/data/crypto/core/glog";
import {
  REPORT_SEALED_BYTES,
  REPORT_SEAL_PARTS,
  REPORT_SEAL_PART_BYTES,
  ReportKeyNotPinnedError,
  ScreenshotsTooLargeError,
  DESCRIPTION_MAX,
  DESCRIPTION_MIN,
  descriptionCounter,
  encodeReportPlaintext,
  reportCapacity,
  reportKeyFor,
  reportSealContext,
  sealReport,
  type ReportContent,
} from "@/features/reports/reportSeal";

// eslint-disable-next-line @typescript-eslint/no-require-imports
const lib = require("../../scripts/report-seal-lib.cjs") as {
  SEALED_BYTES: number;
  PARTS: number;
  PART_BYTES: number;
  reportKeyOf(seed: Uint8Array): {
    xSecret: Uint8Array;
    xPublic: Uint8Array;
    mlkemSeed: Uint8Array;
    mlkemPublic: Uint8Array;
  };
  pinOf(k: unknown): { x25519: string; mlkem: string };
  mergePin(file: unknown, ns: string, pin: unknown): Record<string, unknown>;
  parseSeedHex(t: string): Uint8Array;
  reporterCommit(nonce: string, userId: string): string;
  openReport(
    sealed: Uint8Array,
    row: {
      report_id: string;
      target_kind: string;
      target_conversation_id?: string | null;
      reporter_commit: string;
    },
    key: unknown,
  ): { header: Record<string, unknown>; screenshots: Uint8Array[] };
};

const TEST_SEED = lib.parseSeedHex("11".repeat(32));
const operator = lib.reportKeyOf(TEST_SEED);
const pins = { "devnet/other-ns": lib.pinOf(operator) };
const key = reportKeyFor("devnet/other-ns", pins);

const screenshot = (n: number, fill: number) => {
  const b = new Uint8Array(n).fill(fill);
  b[0] = 0xff;
  b[1] = 0xd8;
  return b;
};

const report: ReportContent = {
  report_id: "2c1d6a4e-8b3f-4a7c-9d2e-1f0a3b4c5d6e",
  reporter_user_id: "carol",
  reporter_nonce: "ab".repeat(32),
  kind: "scam",
  description: "Asks everyone in the group to send SOL to a giveaway address.",
  made_at: 1764000000000,
  target: { kind: "user", user_id: "user-7", name: "Giveaway Bot" },
  screenshots: [screenshot(300_000, 1), screenshot(250_000, 2)],
};

// The server's row: no reporter, only the commitment (oh.ReporterCommit).
const row = {
  report_id: report.report_id,
  target_kind: "user",
  reporter_commit: lib.reporterCommit("ab".repeat(32), "carol"),
};

describe("the report's seal", () => {
  it("is the server's size, in the server's parts", () => {
    const go = readFileSync(join(__dirname, "../../serverless/oramahost/reports.go"), "utf8");
    expect(go).toMatch(/ReportSealParts\s+= 2\b/);
    expect(go).toMatch(/ReportSealPartBytes = 1 << 20/);
    expect([REPORT_SEAL_PARTS, REPORT_SEAL_PART_BYTES, REPORT_SEALED_BYTES]).toEqual([
      lib.PARTS,
      lib.PART_BYTES,
      lib.SEALED_BYTES,
    ]);
  });

  it("what the app seals, the operator's script opens: kind, description, target, the screenshots byte for byte", () => {
    const sealed = sealReport(report, key);
    expect(sealed.length).toBe(REPORT_SEALED_BYTES);
    const opened = lib.openReport(sealed, row, operator);
    expect(opened.header).toMatchObject({
      v: 1,
      kind: "scam",
      description: report.description,
      target: report.target,
      screenshots: [300_000, 250_000],
    });
    expect(
      opened.screenshots.map(s =>
        Buffer.from(s).equals(Buffer.from(report.screenshots[opened.screenshots.indexOf(s)])),
      ),
    ).toEqual([true, true]);
  });

  it("and the core opens each part with the key's stored form: one key, two implementations", () => {
    const sealed = sealReport(report, key);
    const part = openWithKey({
      label: "anchat-report-v1",
      context: reportSealContext(report.report_id, "user", 0),
      key: { form: "hybrid", x25519Secret: operator.xSecret, mlkemSeed: operator.mlkemSeed },
      sealed: sealed.subarray(0, REPORT_SEAL_PART_BYTES),
    });
    expect(part.mine).toBe(true);
  });

  it("every report is 2 MiB: one without screenshots too", () => {
    expect(sealReport({ ...report, screenshots: [] }, key).length).toBe(REPORT_SEALED_BYTES);
  });

  it("the reporter's commitment is the server's (oh.ReporterCommit's vector)", () => {
    const go = readFileSync(join(__dirname, "../../serverless/oramahost/reports_test.go"), "utf8");
    const vector = /reporterCommitVector = "([0-9a-f]{64})"/.exec(go)?.[1];
    expect(lib.reporterCommit("ab".repeat(32), "carol")).toBe(vector);
  });

  it("a reporter the seal names is proven against the row: another account's is refused", () => {
    const sealed = sealReport(report, key);
    // MUTATION: the commitment not checked — a forged reporter gets AnChat's reply.
    expect(() =>
      lib.openReport(
        sealed,
        { ...row, reporter_commit: lib.reporterCommit("ab".repeat(32), "mallory") },
        operator,
      ),
    ).toThrow(/not the account that sent it/);
    expect(lib.openReport(sealed, row, operator).header.reporter_user_id).toBe("carol");
  });

  it("a report opened as another report or target kind does not open", () => {
    const sealed = sealReport(report, key);
    // MUTATION: the context not bound — a reporter's evidence re-filed under another's name.
    for (const other of [
      { ...row, report_id: "3c1d6a4e-8b3f-4a7c-9d2e-1f0a3b4c5d6e" },
      { ...row, target_kind: "group", target_conversation_id: "g" },
    ]) {
      expect(() => lib.openReport(sealed, other, operator)).toThrow(/does not open/);
    }
    // The two parts swapped: each is bound to its place.
    const swapped = new Uint8Array(REPORT_SEALED_BYTES);
    swapped.set(sealed.subarray(REPORT_SEAL_PART_BYTES), 0);
    swapped.set(sealed.subarray(0, REPORT_SEAL_PART_BYTES), REPORT_SEAL_PART_BYTES);
    expect(() => lib.openReport(swapped, row, operator)).toThrow(/does not open/);
  });

  it("a report sealed to another key does not open under the operator's", () => {
    const stranger = lib.reportKeyOf(lib.parseSeedHex("22".repeat(32)));
    const sealed = sealReport(
      report,
      reportKeyFor("devnet/x", { "devnet/x": lib.pinOf(stranger) }),
    );
    expect(() => lib.openReport(sealed, row, operator)).toThrow(/does not open/);
  });

  it("a report past its class is refused by name, before anything is sealed", () => {
    const big = { ...report, screenshots: [screenshot(reportCapacity(), 3)] };
    expect(() => sealReport(big, key)).toThrow(ScreenshotsTooLargeError);
    // At the bound exactly, it fits.
    const header = encodeReportPlaintext({ ...report, screenshots: [new Uint8Array(0)] }).length;
    const fits = { ...report, screenshots: [screenshot(reportCapacity() - header - 10, 4)] };
    expect(sealReport(fits, key).length).toBe(REPORT_SEALED_BYTES);
  });

  it("no pin for the namespace is REPORT_KEY_NOT_PINNED, and the build pins no real key", () => {
    expect(() => reportKeyFor("devnet/anchat-nowhere", pins)).toThrow(ReportKeyNotPinnedError);
    try {
      reportKeyFor("devnet/anchat-nowhere", pins);
    } catch (e) {
      expect((e as ReportKeyNotPinnedError).code).toBe("REPORT_KEY_NOT_PINNED");
    }
    const built = JSON.parse(
      // The example overlay's file (tests/env.ts): the repository holds none.
      readFileSync(join(process.env.ANCHAT_CONFIG_DIR!, "keys", "reportKeys.json"), "utf8"),
    );
    expect(Object.values(built).map(p => JSON.stringify(p))).not.toContain(
      JSON.stringify(lib.pinOf(operator)),
    );
  });

  it("a pin is never overwritten by another key", () => {
    const stranger = lib.pinOf(lib.reportKeyOf(lib.parseSeedHex("22".repeat(32))));
    expect(lib.mergePin(pins, "devnet/other-ns", pins["devnet/other-ns"])).toEqual(pins);
    expect(() => lib.mergePin(pins, "devnet/other-ns", stranger)).toThrow(/another report key/);
    expect(() => lib.parseSeedHex("zz")).toThrow(/64 lowercase hex/);
  });
});

describe("the description's counter", () => {
  it("asks for 30 characters, counted as characters", () => {
    expect(DESCRIPTION_MIN).toBe(30);
  });
  it("says the minimum still to reach, as a warning, until it is reached", () => {
    expect(descriptionCounter(0)).toEqual({ text: "0/30 characters minimum", short: true });
    expect(descriptionCounter(29)).toEqual({ text: "29/30 characters minimum", short: true });
  });
  it("is the plain counter from the minimum on", () => {
    expect(descriptionCounter(30)).toEqual({ text: `30/${DESCRIPTION_MAX}`, short: false });
  });
});
