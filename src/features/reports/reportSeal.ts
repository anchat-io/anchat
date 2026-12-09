/**
 * A report, sealed on the phone to the operator's report key.
 *
 * THE PLAINTEXT (`encodeReportPlaintext`), one byte string:
 *
 *   u32be(len(header)) ‖ header (JSON, UTF-8) ‖ screenshot 1 ‖ screenshot 2 ‖ screenshot 3
 *
 *   header: { v: 1, report_id, reporter_user_id, reporter_nonce, kind, description, made_at,
 *             target: {kind: "user", user_id, name} | {kind: "group", conversation_id, name, slug},
 *             screenshots: [byte length of each, in order] }
 *
 * The screenshots are JPEG bytes with every metadata segment removed
 * (`stripJpegMetadata`). Nothing else of the phone is in it.
 *
 * THE SEAL. `seal_to_key` (the history inbox's hybrid, X25519 + ML-KEM-768),
 * label `anchat-report-v1`, to the namespace's pinned report key
 * (the config overlay's keys/reportKeys.json, imported as `@deployment/reportKeys`; `pnpm report-keys`). The core seals at most a
 * class of 1 MiB, so a report is REPORT_SEAL_PARTS seals of REPORT_SEAL_PART_BYTES
 * back to back: the plaintext cut at each part's capacity, the last part padded.
 * Every report is exactly REPORT_SEALED_BYTES (2 MiB) whatever it holds. Each
 * part's context binds the report id, the target's kind and the part's place
 * (`reportSealContext`): a part moved to another report or another place does
 * not open.
 *
 * WHO REPORTED IS INSIDE, NEVER ON THE SERVER'S ROW (the no-pair rule): the
 * header names the reporter and a 32-byte nonce the phone drew
 * (`reporter_nonce`, 64 hex); `report.create` sends the nonce, and the server
 * keeps only SHA-256(label, nonce, the caller) — a commitment nobody without
 * the nonce can test an account against. The operator, having opened the seal,
 * proves the reporter against it before AnChat replies.
 *
 * The operator's script opens it (scripts/report-seal-lib.cjs, a second
 * implementation over @noble, held equal by tests/specs/report-seal.test.ts).
 * The server constants are `oh.ReportSealParts` / `oh.ReportSealPartBytes`.
 */

// eslint-disable-next-line @typescript-eslint/triple-slash-reference -- the declaration of the Metro-resolved name must reach every type check that loads this file, the tests' included (their tsconfig takes no .d.ts from src/)
/// <reference path="../../config/deploymentPins.d.ts" />
import reportKeys from "@deployment/reportKeys";
import { NAMESPACE_ID } from "@/shared/oramaNetwork";
import { sealToKey, sealToKeyCapacity } from "@/data/crypto/core/glog";
import { fromBase64 } from "@/data/crypto/utils/encoding";
import type { ReportKind } from "./reportKinds";

export const REPORT_SEAL_LABEL = "anchat-report-v1";
export const REPORT_SEAL_PARTS = 2;
export const REPORT_SEAL_PART_BYTES = 1 << 20;
export const REPORT_SEALED_BYTES = REPORT_SEAL_PARTS * REPORT_SEAL_PART_BYTES;
/**
 * The description's bounds, in characters (the screen and the seal hold them).
 * Characters, never words: a language written without spaces would count a whole
 * sentence as one word. 30 is about one short sentence, enough to judge a report.
 */
export const DESCRIPTION_MIN = 30;
export const DESCRIPTION_MAX = 1000;

/**
 * The line under the description: the minimum still to reach, said as a count,
 * until it is reached; the plain counter after. `short` colours it as a warning.
 */
export function descriptionCounter(length: number): { text: string; short: boolean } {
  return length < DESCRIPTION_MIN
    ? { text: `${length}/${DESCRIPTION_MIN} characters minimum`, short: true }
    : { text: `${length}/${DESCRIPTION_MAX}`, short: false };
}
export const SCREENSHOTS_MAX = 3;

export type ReportTarget =
  /** `name`: the person's name as this device shows it (peerDisplayName), never a claim drawn by hand. */
  | { kind: "user"; user_id: string; name: string }
  | { kind: "group"; conversation_id: string; name: string | null; slug: string | null };

export interface ReportContent {
  report_id: string;
  reporter_user_id: string;
  /** 64 lower-case hex: the nonce of the reporter's commitment (see the header). */
  reporter_nonce: string;
  kind: ReportKind;
  description: string;
  made_at: number;
  target: ReportTarget;
  /** JPEG bytes, metadata already stripped. */
  screenshots: readonly Uint8Array[];
}

/** The namespace has no report key pinned for this build: reports are unavailable, by name. */
export class ReportKeyNotPinnedError extends Error {
  readonly code = "REPORT_KEY_NOT_PINNED";
  constructor(namespace: string) {
    super(`no report key is pinned for namespace ${namespace}`);
    this.name = "ReportKeyNotPinnedError";
  }
}

/** The report does not fit its class once the screenshots are in: "Screenshots too large". */
export class ScreenshotsTooLargeError extends Error {
  readonly code = "SCREENSHOTS_TOO_LARGE";
  constructor(
    readonly bytes: number,
    readonly capacity: number,
  ) {
    super(`a report of ${bytes} bytes is past its ${capacity}`);
    this.name = "ScreenshotsTooLargeError";
  }
}

export interface ReportKey {
  x25519Public: Uint8Array;
  mlkemPublic: Uint8Array;
}

function b64(s: unknown, len: number, what: string): Uint8Array {
  if (typeof s !== "string") throw new Error(`reportKeys.json: ${what} is not base64`);
  const out = fromBase64(s);
  if (out.length !== len)
    throw new Error(`reportKeys.json: ${what} is ${out.length} bytes, not ${len}`);
  return out;
}

/**
 * The pinned report key of `namespace` — the network-qualified id
 * (`ENV.NAMESPACE_ID`, `<network>/<namespace>`) — from `pins` (the build's file by default).
 */
export function reportKeyFor(
  namespace: string,
  pins: Record<string, unknown> = reportKeys as Record<string, unknown>,
): ReportKey {
  if (!NAMESPACE_ID.test(namespace)) {
    throw new Error(
      `reportKeys.json is keyed <network>/<namespace>, not ${JSON.stringify(namespace)}`,
    );
  }
  const pin = pins[namespace] as { x25519?: unknown; mlkem?: unknown } | undefined;
  if (!pin) throw new ReportKeyNotPinnedError(namespace);
  return {
    x25519Public: b64(pin.x25519, 32, "x25519"),
    mlkemPublic: b64(pin.mlkem, 1184, "mlkem"),
  };
}

/** The plaintext one seal of the report's class holds. */
export function reportPartCapacity(): number {
  return sealToKeyCapacity("hybrid", REPORT_SEAL_PART_BYTES);
}

/** The most plaintext a report holds. */
export function reportCapacity(): number {
  return REPORT_SEAL_PARTS * reportPartCapacity();
}

const utf8 = new TextEncoder();

/** The header the plaintext opens with (and the preview shows field by field). */
export function reportHeaderOf(c: ReportContent): Record<string, unknown> {
  return {
    v: 1,
    report_id: c.report_id,
    reporter_user_id: c.reporter_user_id,
    reporter_nonce: c.reporter_nonce,
    kind: c.kind,
    description: c.description,
    made_at: c.made_at,
    target: c.target,
    screenshots: c.screenshots.map(s => s.length),
  };
}

/** A reporter nonce as the server takes it: 64 lower-case hex. */
export function isReporterNonce(s: string): boolean {
  return /^[0-9a-f]{64}$/.test(s);
}

export function encodeReportPlaintext(c: ReportContent): Uint8Array {
  if (!isReporterNonce(c.reporter_nonce)) throw new Error("a report's reporter nonce is 64 hex");
  if (c.screenshots.length > SCREENSHOTS_MAX)
    throw new Error("a report holds at most 3 screenshots");
  const header = utf8.encode(JSON.stringify(reportHeaderOf(c)));
  const total = 4 + header.length + c.screenshots.reduce((n, s) => n + s.length, 0);
  const out = new Uint8Array(total);
  new DataView(out.buffer).setUint32(0, header.length, false);
  out.set(header, 4);
  let at = 4 + header.length;
  for (const s of c.screenshots) {
    out.set(s, at);
    at += s.length;
  }
  return out;
}

/** The context of part `index`: the report, its target's kind and the part's place. */
export function reportSealContext(
  reportId: string,
  targetKind: ReportTarget["kind"],
  index: number,
): Uint8Array {
  return utf8.encode(
    JSON.stringify([REPORT_SEAL_LABEL, reportId, targetKind, index, REPORT_SEAL_PARTS]),
  );
}

/**
 * Seal the report: REPORT_SEALED_BYTES, always. Throws ScreenshotsTooLargeError
 * when it does not fit (nothing is sealed), the core's own error for a key it
 * refuses. `seeds` (32 bytes each) is the derandomised form, for the vectors only.
 */
export function sealReport(
  c: ReportContent,
  key: ReportKey,
  seeds?: readonly Uint8Array[],
): Uint8Array {
  const plaintext = encodeReportPlaintext(c);
  const cap = reportPartCapacity();
  if (plaintext.length > REPORT_SEAL_PARTS * cap) {
    throw new ScreenshotsTooLargeError(plaintext.length, REPORT_SEAL_PARTS * cap);
  }
  const out = new Uint8Array(REPORT_SEALED_BYTES);
  for (let i = 0; i < REPORT_SEAL_PARTS; i++) {
    const part = sealToKey({
      label: REPORT_SEAL_LABEL,
      context: reportSealContext(c.report_id, c.target.kind, i),
      recipient: { form: "hybrid", x25519Public: key.x25519Public, mlkemPublic: key.mlkemPublic },
      plaintext: plaintext.subarray(
        Math.min(i * cap, plaintext.length),
        Math.min((i + 1) * cap, plaintext.length),
      ),
      classBytes: REPORT_SEAL_PART_BYTES,
      seed: seeds?.[i],
    });
    out.set(part, i * REPORT_SEAL_PART_BYTES);
  }
  return out;
}
