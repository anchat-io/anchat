#!/usr/bin/env node
/**
 * wire-sizes-codegen — the sizes of what the client hands the server, and the
 * limits DERIVED from them, written ONCE.
 *
 * `src/data/crypto/v2/wireSizes.json` holds the FACTS: the body the database
 * takes, the statements a transaction holds, the control size of each cipher
 * suite, the pieces an envelope is made of. Each fact is pinned against the real
 * thing by a spec (`tests/specs/direct-message-v2.test.ts` for the client's pieces,
 * the Go tests of the functions for the server's statements). THIS FILE holds
 * the arithmetic, once, and writes its results as constants for both sides:
 *
 *   serverless/oramahost/wiresizes_gen.go     the functions (TinyGo wasm cannot import TS)
 *   src/data/crypto/v2/wireSizes.gen.ts       the client
 *   native/crypto-core/src/wire_sizes_gen.rs  the native core's deposit opener and
 *                                             sealer (the iOS NSE opens deposits there)
 *   scripts/wasm-db-harness/wiresizes_gen.go  the wasm harness (a module of its own)
 *
 * so the number a function refuses at and the number the client splits at are
 * ONE number, and a change to a fact moves both or fails `db:codegen:check`.
 *
 * THE FACTS PER SUITE. The control size, the sealed header
 * and the sealed handshake are facts of a cipher suite: each is a map from every
 * suite a supported build seals to its size, and the three maps name the same
 * suites. Suite 2's header is 366 bytes against suite 1's 2438, its handshake
 * front 2 bytes more (the initiator's accepted set). Every envelope below
 * is computed PER SUITE, under that suite's own sizes, and every limit is the
 * largest any suite gives: so no limit moves while suite 1 is sealed, and the day
 * suite 1 leaves the maps the limits fall to suite 2's.
 *
 * THE ARITHMETIC (for each suite s, then the largest over the suites)
 *
 *   ratchet envelope   = framing + sealed header[s] + (control size[s] + AEAD overhead)
 *   handshake envelope = framing + sealed handshake[s] + ratchet envelope
 *   confirm envelope   = framing + sealed confirmation + ratchet envelope
 *   largest envelope   = the larger of the two, the largest over the suites
 *   base64             = 4 * ceil(n / 3)
 *
 *   device-mail bound  = base64(largest envelope)
 *                        what `device-mail-send` counts (the envelope as text)
 *
 *   per entry          = base64(largest envelope) + per-entry overhead
 *                        one envelope inside the statement(s) that store it
 *   by body            = floor((database body - request overhead) / per entry)
 *   archive per call   = min(by body, floor(statements per transaction /
 *                        statements per entry))
 *   sender key per call= by body (each entry is a statement of its own)
 *
 *   padmé(n)           = the Padmé length of n (padding.ts), reproduced here
 *   worst message      = padmé(max(largest framed body, 1024))
 *                        the largest framed body is a FACT, not arithmetic: the
 *                        length `padPlaintext` frames (4 + the sealed layer's
 *                        data) for the bound body `encodeBoundBody` writes at
 *                        every maximum at once — the text at
 *                        `messageMaxChars` UTF-16 units of a control character
 *                        (6 bytes each as JSON), a link preview of
 *                        `linkPreviewMaxBytes` of JSON, `messageMaxAttachments`
 *                        keys with thumbnails, twice the device limit addressed
 *                        at the longest device id, the longest purpose and
 *                        numbers, the sender's card key at the largest epoch (a
 *                        group message carries it, a direct one the addressed
 *                        devices: the fact bounds both).
 *                        `tests/specs/message-limits.test.ts` builds that
 *                        body with the real encoder and holds the fact EQUAL to it,
 *                        and the send path refuses a body past any of the maxima
 *                        (`requireSendableBody`). It replaced "chars x 4 + 1024",
 *                        which a body of control characters, a preview or the
 *                        attachment keys went past.
 *   worst envelope     = framing + sealed header[s] + worst message + AEAD overhead,
 *                        with a sealed handshake[s] in front (a device with no
 *                        session), the largest over the suites
 *   message ceiling    = (2 x devices per account) x (base64(worst envelope) +
 *                        per-entry overhead) + request overhead
 *                        what `message-create` accepts as `encrypted_content`: a
 *                        direct message carries one envelope per device of the
 *                        recipient and per other device of the sender, and a
 *                        roster holds at most `maxDevicesPerAccount` (the chain
 *                        rule refuses one more), so at most twice that many.
 *
 *   THE DEPOSIT: every deposit a build writes is
 *   k x the class, k the smallest that fits, 1 <= k <= depositMaxClasses.
 *   The class is ONE number for the whole build, whatever session a deposit
 *   carries (a class per suite would name the suite on the wire):
 *
 *   deposit class      = depositClassBytes[depositSuite]
 *                        `depositSuite` is the session suite whose worst short
 *                        deposit (a short message still carrying its handshake)
 *                        the class is sized for; `tests/specs/deposit-size-class.test.ts`
 *                        builds that deposit from a real envelope and holds it
 *                        to k = 1. Moving `depositSuite` moves the native core's
 *                        deposit class too (`wire_sizes_gen.rs`, written here): a
 *                        new core version and a native rebuild go with it.
 *   deposit max        = deposit class x depositMaxClasses
 *   deposit max base64 = base64(deposit max)
 *                        what `mailbox-deposit` accepts as `blob`.
 *
 *   THE ARCHIVE KEY PACKAGE: a part of the history keys an own device
 *   hands a device added to the account (`archive.keys`, archiveKeyPackage.ts)
 *   is one deposit of at most `depositMaxClasses` classes. Its sealed layer
 *   (content-padded, so a Padmé fixed point) is bounded by the worst carrier:
 *
 *   part layer bound   = the largest Padmé fixed point P >= 1024 with
 *                        deposit header + AEAD overhead + 4 + deposit hint
 *                        + framing + sealed handshake[s] + framing
 *                        + sealed header[s] + P + AEAD overhead <= deposit max,
 *                        for every suite s (suite 1's header is the largest)
 *                        `depositHintBytes` is the deposit's hint at its
 *                        longest: the kind, the framed sender user id (36) and
 *                        device id (64), the body's frame and the framed tell
 *                        (`archive-key-package.test.ts` pins it against a real
 *                        deposit). A client fact only: no function reads it.
 *
 *   THE MEDIA CAPS: the most bytes of plaintext an
 *   image thumbnail or a video's first frame (`thumbnailMaxBytes`) and an avatar
 *   (`avatarMaxBytes`) may be. The client re-encodes under them at encode
 *   (`encodeUnderCap`), and refuses by name what no step brings under; the server
 *   refuses a stored thumbnail past the sealed size of a file of the cap
 *   (`attachment-upload-meta`, oh.SealedFileBytes). Chosen from what the encoders
 *   produce today, measured with Apple ImageIO (`sips`, the encoder
 *   expo-image-manipulator and expo-video-thumbnails use on iOS) on three
 *   photographs (6016x6016 and 3840x2160 wallpapers) and two synthetic worst
 *   cases (fractal plasma + noise, pure noise, 4032x3024):
 *
 *     image thumbnail (width 200, q0.7)       4.6-9.5 KB; 218 KB for a
 *                                             1080x19456 screenshot (200x3603)
 *     video first frame (full size, q0.7)     1080p 118-395 KB (photos), 546 KB-
 *                                             1.2 MB (synthetic); 4K 0.4-1.5 MB
 *                                             (photos), 3.3-6.6 MB (synthetic)
 *     avatar (long side 1920, q0.8)           197-462 KB (photos), 1.0-2.0 MB
 *                                             (synthetic) — what the sealing
 *                                             path guarantees (compressImage),
 *                                             and a group avatar as it is sent
 *     own avatar as picked today              30-42 KB (photos), 56-70 KB
 *       (downscaleAvatar 512 q0.85, then      (synthetic)
 *        compressImage q0.8)
 *
 *   thumbnailMaxBytes = 512 KiB: every 1080p frame of a photograph measured with
 *   ~30% margin, every image thumbnail by more than 2x; a 4K frame is brought
 *   under by the re-encode (4K at q0.4 is still 715 KB, so it scales).
 *   avatarMaxBytes = 1 MiB: every photograph at the 1920 cap with more than 2x
 *   margin; only synthetic detail is re-encoded.
 *
 * WHY EVERY CALL THAT SHIPS MANY ENVELOPES TAKES ITS BOUND FROM HERE. A group
 * is unlimited on the paid tiers, so any fixed ceiling is eventually hit; and a
 * bound chosen by hand silently stops being true when an envelope grows (the
 * control size went 16 KiB -> 1 KiB in this change, and the old hand-written
 * 200 was already over the 100 statements a transaction holds). What is past a
 * bound is queued as rows of its own, in the same transaction, by the client.
 *
 *   node scripts/wire-sizes-codegen.mjs            write the two files
 *   node scripts/wire-sizes-codegen.mjs --check    exit 1 when either is stale
 *   --root <dir>                                   read/write under <dir> (tests)
 *
 * Wired into `pnpm db:codegen` / `db:codegen:check`.
 */

import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const argv = process.argv.slice(2);
const checkOnly = argv.includes("--check");
const rootAt = argv.indexOf("--root");
const ROOT = rootAt >= 0 ? resolve(argv[rootAt + 1]) : resolve(__dirname, "..");

const SOURCE = join(ROOT, "src", "data", "crypto", "v2", "wireSizes.json");
const GO_FILE = join(ROOT, "serverless", "oramahost", "wiresizes_gen.go");
const TS_FILE = join(ROOT, "src", "data", "crypto", "v2", "wireSizes.gen.ts");
const RS_FILE = join(ROOT, "native", "crypto-core", "src", "wire_sizes_gen.rs");
const HARNESS_FILE = join(ROOT, "scripts", "wasm-db-harness", "wiresizes_gen.go");

const FACTS = [
  "rqliteBodyBytes",
  "maxBatchOps",
  "aeadOverheadBytes",
  "envelopeFramingBytes",
  "sealedConfirmationBytes",
  "requestOverheadBytes",
  "perEntryOverheadBytes",
  "archiveOpsPerEntry",
  "maxDevicesPerAccount",
  "messageMaxChars",
  "messageMaxAttachments",
  "linkPreviewMaxBytes",
  "messageBodyMaxFramedBytes",
  "payloadEntryOverheadBytes",
];

/**
 * The deposit's facts. Emitted as `WireDeposit*` in Go, as the server's
 * other facts are, and as `DEPOSIT_*` in TS, the names the deposit code and the
 * wave after it read.
 */
const DEPOSIT_FACTS = ["depositHeaderBytes", "depositMaxClasses", "depositSuite"];

/**
 * The media caps: `THUMBNAIL_MAX_BYTES` / `AVATAR_MAX_BYTES`
 * in TS, `ThumbnailMaxBytes` / `AvatarMaxBytes` in Go. Measured in the header.
 */
const MEDIA_FACTS = ["thumbnailMaxBytes", "avatarMaxBytes"];

/**
 * Facts the client alone derives from (`WIRE_DEPOSIT_HINT_BYTES` in TS): never emitted
 * for the functions, which refuse nothing by them.
 */
const CLIENT_FACTS = ["depositHintBytes"];

/**
 * The facts of a cipher suite: each maps every suite a
 * supported build seals to its size, and all three name the same suites.
 * Emitted per suite (`WIRE_SEALED_HEADER_BYTES[2]` in TS,
 * `WireSealedHeaderBytesSuite2` in Go).
 */
const SUITE_FACTS = ["controlBytes", "sealedHeaderBytes", "sealedHandshakeBytes"];

const whole = n => Number.isSafeInteger(n) && n > 0;
// padding.ts CONTENT_MIN_BYTES: a content plaintext pads to at least this.
const CONTENT_MIN_BYTES = 1024;
const base64Length = n => 4 * Math.ceil(n / 3);

/** Padmé (Kerschbaum 2019), as `padmeLength` in src/data/crypto/v2/padding.ts. */
function padme(length) {
  if (length < 2) return length;
  const e = 31 - Math.clz32(length);
  const s = 32 - Math.clz32(e);
  const step = 2 ** (e - s);
  return Math.ceil(length / step) * step;
}

function derive(facts) {
  for (const name of FACTS) {
    if (!whole(facts[name])) {
      console.error(`[wire-sizes] "${name}" must be a whole positive number.`);
      process.exit(1);
    }
  }
  for (const name of SUITE_FACTS) {
    const map = facts[name];
    if (!map || typeof map !== "object" || Array.isArray(map) || Object.keys(map).length === 0) {
      console.error(`[wire-sizes] "${name}" must map each cipher suite id to its size.`);
      process.exit(1);
    }
    for (const [id, bytes] of Object.entries(map)) {
      if (!/^[1-9][0-9]*$/.test(id) || Number(id) > 255 || !whole(bytes)) {
        console.error(
          `[wire-sizes] "${name}" suite "${id}": a suite is a byte above 0 and a size a whole positive number, got ${bytes}.`,
        );
        process.exit(1);
      }
    }
  }
  // One set of suites: a suite with a control size and no header size is a
  // suite whose envelope nobody can bound.
  const suiteIds = Object.keys(facts.controlBytes).sort((a, b) => Number(a) - Number(b));
  for (const name of SUITE_FACTS) {
    const ids = Object.keys(facts[name]).sort((a, b) => Number(a) - Number(b));
    if (ids.join(",") !== suiteIds.join(",")) {
      console.error(
        `[wire-sizes] "${name}" names suites ${ids.join(", ")}, "controlBytes" names ${suiteIds.join(", ")}: every suite fact names the same suites.`,
      );
      process.exit(1);
    }
  }
  for (const [id, bytes] of Object.entries(facts.controlBytes)) {
    // A Padmé fixed point (padding.ts controlProfile): a control is the length of a content
    // message of that bucket. A power of two is one kind; 1408 (suite 2) another.
    if (!whole(bytes) || padme(bytes) !== bytes) {
      console.error(
        `[wire-sizes] suite "${id}": a control size is a Padmé fixed point, got ${bytes}.`,
      );
      process.exit(1);
    }
  }
  for (const name of [...DEPOSIT_FACTS, ...MEDIA_FACTS, ...CLIENT_FACTS]) {
    if (!whole(facts[name])) {
      console.error(`[wire-sizes] "${name}" must be a whole positive number.`);
      process.exit(1);
    }
  }
  const classes = facts.depositClassBytes;
  if (!classes || typeof classes !== "object" || Object.keys(classes).length === 0) {
    console.error(
      '[wire-sizes] "depositClassBytes" must map each cipher suite id to its deposit class.',
    );
    process.exit(1);
  }
  // The smallest deposit there is: the header, the tag and the plaintext's
  // length field around one byte of kind. A class that cannot hold it is wrong.
  const smallestDeposit = facts.depositHeaderBytes + facts.aeadOverheadBytes + 4 + 1;
  for (const [id, bytes] of Object.entries(classes)) {
    if (!/^[1-9][0-9]*$/.test(id) || !whole(bytes) || bytes < smallestDeposit) {
      console.error(
        `[wire-sizes] suite "${id}": a deposit class is a whole number of at least ${smallestDeposit} bytes, got ${bytes}.`,
      );
      process.exit(1);
    }
  }
  const depositClassBytes = classes[String(facts.depositSuite)];
  if (depositClassBytes === undefined) {
    console.error(
      `[wire-sizes] "depositSuite" ${facts.depositSuite} has no class in "depositClassBytes".`,
    );
    process.exit(1);
  }
  const unknown = Object.keys(facts).filter(
    k =>
      !SUITE_FACTS.includes(k) &&
      k !== "depositClassBytes" &&
      !FACTS.includes(k) &&
      !DEPOSIT_FACTS.includes(k) &&
      !MEDIA_FACTS.includes(k) &&
      !CLIENT_FACTS.includes(k),
  );
  if (unknown.length) {
    console.error(`[wire-sizes] unknown fact(s) ${unknown.join(", ")}.`);
    process.exit(1);
  }

  const maxControlBytes = Math.max(...Object.values(facts.controlBytes));
  // Each suite's envelopes under its own sizes; the limit is the largest.
  const largestEnvelopeOf = id => {
    const ratchetEnvelope =
      facts.envelopeFramingBytes +
      facts.sealedHeaderBytes[id] +
      (facts.controlBytes[id] + facts.aeadOverheadBytes);
    const handshakeEnvelope =
      facts.envelopeFramingBytes + facts.sealedHandshakeBytes[id] + ratchetEnvelope;
    const confirmEnvelope =
      facts.envelopeFramingBytes + facts.sealedConfirmationBytes + ratchetEnvelope;
    return Math.max(handshakeEnvelope, confirmEnvelope);
  };
  const largestEnvelope = Math.max(...suiteIds.map(largestEnvelopeOf));
  const maxControlEnvelopeBase64 = base64Length(largestEnvelope);
  const perEntry = maxControlEnvelopeBase64 + facts.perEntryOverheadBytes;
  const byBody = Math.floor((facts.rqliteBodyBytes - facts.requestOverheadBytes) / perEntry);
  const archive = Math.min(byBody, Math.floor(facts.maxBatchOps / facts.archiveOpsPerEntry));
  if (archive < 1 || byBody < 1) {
    console.error("[wire-sizes] a single envelope does not fit a call: the facts are wrong.");
    process.exit(1);
  }
  // The content profile's floor, then Padmé (padding.ts paddedLength).
  const worstMessage = padme(Math.max(facts.messageBodyMaxFramedBytes, CONTENT_MIN_BYTES));
  const worstMessageEnvelope = Math.max(
    ...suiteIds.map(
      id =>
        facts.envelopeFramingBytes +
        facts.sealedHandshakeBytes[id] +
        (facts.envelopeFramingBytes +
          facts.sealedHeaderBytes[id] +
          worstMessage +
          facts.aeadOverheadBytes),
    ),
  );
  const messageCiphertextMaxBytes =
    2 *
      facts.maxDevicesPerAccount *
      (base64Length(worstMessageEnvelope) + facts.payloadEntryOverheadBytes) +
    facts.requestOverheadBytes;
  const depositMaxBytes = depositClassBytes * facts.depositMaxClasses;
  // The archive key package's part: the largest content-padded layer whose deposit, carrying
  // a handshake under the largest header of any suite, fits the most classes a deposit spans.
  const partCarrier = Math.max(
    ...suiteIds.map(
      id =>
        facts.envelopeFramingBytes +
        facts.sealedHandshakeBytes[id] +
        facts.envelopeFramingBytes +
        facts.sealedHeaderBytes[id] +
        facts.aeadOverheadBytes,
    ),
  );
  const partRoom =
    depositMaxBytes -
    (facts.depositHeaderBytes + facts.aeadOverheadBytes + 4 + facts.depositHintBytes) -
    partCarrier;
  let archiveKeyPartMaxLayerBytes = partRoom;
  while (archiveKeyPartMaxLayerBytes >= CONTENT_MIN_BYTES) {
    if (padme(archiveKeyPartMaxLayerBytes) === archiveKeyPartMaxLayerBytes) break;
    archiveKeyPartMaxLayerBytes -= 1;
  }
  if (archiveKeyPartMaxLayerBytes < CONTENT_MIN_BYTES) {
    console.error("[wire-sizes] no archive key part fits a deposit: the facts are wrong.");
    process.exit(1);
  }
  return {
    archiveKeyPartMaxLayerBytes,
    depositClassBytes,
    depositMaxBytes,
    depositMaxBase64: base64Length(depositMaxBytes),
    suiteIds,
    maxControlBytes,
    largestEnvelope,
    maxControlEnvelopeBase64,
    archiveDistributeMaxEntries: archive,
    messageCiphertextMaxBytes,
  };
}

const camel = s => s.replace(/([A-Z])/g, "_$1").toUpperCase();
const pascal = s => s[0].toUpperCase() + s.slice(1);

/** `Name = value` lines of a Go const block, the `=` aligned the way gofmt does. */
function goLines(obj, names, prefix = "") {
  const goName = n => `${prefix}${pascal(n)}`;
  const width = Math.max(...names.map(n => goName(n).length));
  return names.map(n => `\t${goName(n).padEnd(width)} = ${obj[n]}`).join("\n");
}

/** `WireSealedHeaderBytesSuite2 = 366`, aligned, for every suite fact and suite. */
function goSuiteLines(facts, ids) {
  const rows = SUITE_FACTS.flatMap(name =>
    ids.map(id => [`Wire${pascal(name)}Suite${id}`, facts[name][id]]),
  );
  const width = Math.max(...rows.map(([n]) => n.length));
  return rows.map(([n, v]) => `\t${n.padEnd(width)} = ${v}`).join("\n");
}

function emitGo(facts, derived) {
  return `// Code generated by scripts/wire-sizes-codegen.mjs from
// src/data/crypto/v2/wireSizes.json. DO NOT EDIT.

package oramahost

// The FACTS the limits below are derived from (the arithmetic is in the
// script's header, once). Each is pinned against the real thing by a test.
const (
${goLines(facts, FACTS, "Wire")}
)

// The facts of each cipher suite a supported build seals:
// its control size, its sealed ratchet header and its sealed handshake front.
const (
${goSuiteLines(facts, derived.suiteIds)}
)

// What the sealed layer pads a control plaintext to, at the largest control
// size of any suite this build seals, and the largest envelope that carries it.
const (
${goLines(derived, ["maxControlBytes", "largestEnvelope"])}
)

// MaxControlEnvelopeBase64 is what device-mail-send counts: the largest
// envelope (a handshake in front of a ratchet message at the control size), as
// base64 text.
const MaxControlEnvelopeBase64 = ${derived.maxControlEnvelopeBase64}

// The most envelopes one call may carry: the database body's worth of the
// largest envelope, and for the archive's one transaction also the statements a
// transaction holds. What is past it the client queues as rows of its own.
const (
${goLines(derived, ["archiveDistributeMaxEntries"])}
)

// MessageCiphertextMaxBytes is what message-create accepts as encrypted_content:
// at most twice the devices of an account, one envelope each, at the largest
// message there is.
const MessageCiphertextMaxBytes = ${derived.messageCiphertextMaxBytes}

// The deposit: its header, the most classes one
// deposit spans, and the session suite the class is sized for.
const (
${goLines(facts, DEPOSIT_FACTS, "Wire")}
)

// Every deposit is k x DepositClassBytes, 1 <= k <= WireDepositMaxClasses:
// mailbox-deposit refuses any other length, and DepositMaxBase64 is the most
// blob text it reads.
const (
${goLines(derived, ["depositClassBytes", "depositMaxBytes", "depositMaxBase64"])}
)

// The most plaintext bytes a thumbnail (an image's, a video's first frame) and an
// avatar may be. The client re-encodes under them; attachment-upload-meta refuses
// a stored thumbnail past SealedFileBytes(ThumbnailMaxBytes). Measured in the
// script's header.
const (
${goLines(facts, MEDIA_FACTS)}
)
`;
}

function emitRust(facts, derived) {
  return `// Code generated by scripts/wire-sizes-codegen.mjs from
// src/data/crypto/v2/wireSizes.json. DO NOT EDIT.

//! The deposit's sizes, the same numbers the client
//! (\`wireSizes.gen.ts\`) and the functions (\`wiresizes_gen.go\`) read: every
//! deposit is k x DEPOSIT_CLASS_BYTES, 1 <= k <= DEPOSIT_MAX_CLASSES.

/// \`DEPOSIT_CLASS_BYTES\`: the class of session suite ${facts.depositSuite}, the suite of new sessions.
pub(crate) const DEPOSIT_CLASS_BYTES: usize = ${derived.depositClassBytes};
/// \`DEPOSIT_HEADER_BYTES\`.
pub(crate) const DEPOSIT_HEADER_BYTES: usize = ${facts.depositHeaderBytes};
/// \`DEPOSIT_MAX_CLASSES\`.
pub(crate) const DEPOSIT_MAX_CLASSES: usize = ${facts.depositMaxClasses};
/// \`WIRE_AEAD_OVERHEAD_BYTES\`.
pub(crate) const AEAD_OVERHEAD_BYTES: usize = ${facts.aeadOverheadBytes};
`;
}

function emitHarness(derived) {
  return `// Code generated by scripts/wire-sizes-codegen.mjs from
// src/data/crypto/v2/wireSizes.json. DO NOT EDIT.

package main

// depositClassBytes is oramahost.DepositClassBytes: a deposit is k of these.
const depositClassBytes = ${derived.depositClassBytes}
`;
}

function emitTs(facts, derived) {
  const lines = (obj, names, prefix = "") =>
    names.map(n => `export const ${prefix}${camel(n)} = ${obj[n]};`).join("\n");
  return `// Code generated by scripts/wire-sizes-codegen.mjs from
// src/data/crypto/v2/wireSizes.json. DO NOT EDIT.

// The FACTS the limits below are derived from (the arithmetic is in the
// script's header, once). Each is pinned against the real thing by a test.
${lines(facts, FACTS, "WIRE_")}

/**
 * The facts of each cipher suite a supported build seals,
 * by suite id: its control size, its sealed ratchet header, its sealed handshake
 * front. The suite registry (\`cipherSuite.ts\`) reads the same file.
 */
${SUITE_FACTS.map(
  n =>
    `export const WIRE_${camel(n)} = { ${derived.suiteIds
      .map(id => `${id}: ${facts[n][id]}`)
      .join(", ")} } as const;`,
).join("\n")}

/** The largest control size of any suite this build seals, and the largest envelope that carries it. */
${lines(derived, ["maxControlBytes", "largestEnvelope"])}

/** What device-mail-send counts: the largest envelope as base64 text. */
export const MAX_CONTROL_ENVELOPE_BASE64 = ${derived.maxControlEnvelopeBase64};

/**
 * The most envelopes one call may carry. What is past it is queued as rows of
 * its own, in the same transaction.
 */
export const ARCHIVE_DISTRIBUTE_MAX_ENTRIES = ${derived.archiveDistributeMaxEntries};

/**
 * What message-create accepts as \`encrypted_content\`: at most twice the devices
 * of an account, one envelope each, at the largest message there is.
 */
export const MESSAGE_CIPHERTEXT_MAX_BYTES = ${derived.messageCiphertextMaxBytes};

/**
 * The deposit: its header, the most classes one deposit
 * spans, and the session suite the class is sized for.
 */
${DEPOSIT_FACTS.map(n => `export const ${camel(n)} = ${facts[n]};`).join("\n")}

/**
 * Every deposit is k x DEPOSIT_CLASS_BYTES, 1 <= k <= DEPOSIT_MAX_CLASSES; the
 * server refuses any other length, and reads at most DEPOSIT_MAX_BASE64 of text.
 */
${lines(derived, ["depositClassBytes", "depositMaxBytes", "depositMaxBase64"])}

/** The deposit's hint at its longest (a client fact: no function reads it). */
${lines(facts, CLIENT_FACTS, "WIRE_")}

/**
 * The largest sealed layer (content-padded, a Padmé fixed point) one part of an archive key
 * package may be: its deposit, with a handshake under the largest header of any suite, spans
 * at most DEPOSIT_MAX_CLASSES classes.
 */
${lines(derived, ["archiveKeyPartMaxLayerBytes"])}

/**
 * The most plaintext bytes a thumbnail (an image's, a video's first frame) and an
 * avatar may be: re-encoded under at encode (\`encodeUnderCap\`), and a stored
 * thumbnail past its sealed size is refused by the server. Measured in the
 * script's header.
 */
${lines(facts, MEDIA_FACTS)}
`;
}

const facts = JSON.parse(readFileSync(SOURCE, "utf8"));
const derived = derive(facts);
const outputs = [
  [GO_FILE, emitGo(facts, derived), "serverless/oramahost/wiresizes_gen.go"],
  [TS_FILE, emitTs(facts, derived), "src/data/crypto/v2/wireSizes.gen.ts"],
  [RS_FILE, emitRust(facts, derived), "native/crypto-core/src/wire_sizes_gen.rs"],
  [HARNESS_FILE, emitHarness(derived), "scripts/wasm-db-harness/wiresizes_gen.go"],
];

if (checkOnly) {
  let stale = false;
  for (const [file, code, name] of outputs) {
    let committed = null;
    try {
      committed = readFileSync(file, "utf8");
    } catch {
      console.error(`[wire-sizes] MISSING: ${name} — run \`node scripts/wire-sizes-codegen.mjs\`.`);
      stale = true;
      continue;
    }
    if (committed !== code) {
      console.error(
        `[wire-sizes] DRIFT: ${name} does not match src/data/crypto/v2/wireSizes.json.\n` +
          "  The functions and the client would refuse and split at different numbers. Run `node scripts/wire-sizes-codegen.mjs`.",
      );
      stale = true;
    }
  }
  if (stale) process.exit(1);
  console.log(`[wire-sizes] ${outputs.map(o => o[2]).join(", ")} up to date.`);
} else {
  for (const [file, code] of outputs) writeFileSync(file, code, "utf8");
  console.log(`[wire-sizes] wrote ${outputs.map(o => o[2]).join(", ")}`);
}
