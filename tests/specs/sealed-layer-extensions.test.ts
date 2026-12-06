/**
 * The sealed layer's extension slot: types 1
 * (the sender certificate) and 2 (`sealed_at`) are known and come together;
 * type 3 and up is refused by name; the slot has one encoding — ascending
 * types, each once.
 */
import { canonicalBytes } from "@/data/crypto/v2/canonical";
import { padPlaintext } from "@/data/crypto/v2/padding";
import {
  openControlLayerWithExtensions,
  openLayer,
  openLayerWithExtensions,
  SealedLayerError,
  sealLayer,
  UnknownSealedExtensionError,
} from "@/data/crypto/v2/sealedLayer";
import { SenderCertError } from "@/data/crypto/v2/senderCert";
import { controlProfile } from "@/data/crypto/v2/padding";

const content = new TextEncoder().encode("hello");
const cert = new Uint8Array(300).fill(7);
const SEALED_AT = 1_790_000_001_123;

/** A layer whose slot holds exactly these (type, value) pairs, padded as content. */
function layerWith(entries: Array<[string, Uint8Array]>): Uint8Array {
  const slot = canonicalBytes(entries.flat());
  return padPlaintext(canonicalBytes([slot, content]), "content");
}

const dec = (n: number) => new TextEncoder().encode(String(n));

describe("the sealed layer's extensions", () => {
  it("carries a certificate and sealed_at, and hands both back", () => {
    const layer = sealLayer(content, "content", { senderCert: cert, sealedAtMs: SEALED_AT });
    const opened = openLayerWithExtensions(layer, "content");
    // MUTATION: types 1 and 2 not in KNOWN_EXTENSION_TYPES — refused as unknown.
    expect(opened.content).toEqual(content);
    expect(opened.extensions.senderCert).toEqual(cert);
    expect(opened.extensions.sealedAtMs).toBe(SEALED_AT);
    // The plain reader reads the same content.
    expect(openLayer(layer, "content")).toEqual(content);
  });

  it("is empty when no extension is given, as it always was", () => {
    const layer = sealLayer(content, "content");
    expect(openLayerWithExtensions(layer, "content").extensions).toEqual({});
  });

  it("reads them in a control layer too", () => {
    const profile = controlProfile(2048);
    const layer = sealLayer(content, profile, { senderCert: cert, sealedAtMs: SEALED_AT });
    const opened = openControlLayerWithExtensions(layer, () => profile);
    expect(opened.extensions.sealedAtMs).toBe(SEALED_AT);
  });

  it("refuses type 3 and up by name", () => {
    // MUTATION: an unknown type skipped — a future security field an old build ignores.
    expect(() =>
      openLayer(
        layerWith([
          ["1", cert],
          ["2", dec(SEALED_AT)],
          ["3", new Uint8Array(1)],
        ]),
        "content",
      ),
    ).toThrow(UnknownSealedExtensionError);
  });

  it("refuses a repeated type, and types out of order", () => {
    // MUTATION: the order check dropped — two encodings of one layer.
    expect(() =>
      openLayer(
        layerWith([
          ["1", cert],
          ["1", cert],
          ["2", dec(SEALED_AT)],
        ]),
        "content",
      ),
    ).toThrow(SealedLayerError);
    expect(() =>
      openLayer(
        layerWith([
          ["2", dec(SEALED_AT)],
          ["1", cert],
        ]),
        "content",
      ),
    ).toThrow(SealedLayerError);
  });

  it("refuses one without the other", () => {
    // MUTATION: the pairing check dropped — a certificate nobody can date.
    for (const entries of [[["1", cert]], [["2", dec(SEALED_AT)]]] as Array<
      Array<[string, Uint8Array]>
    >) {
      expect(() => openLayer(layerWith(entries), "content")).toThrow(
        expect.objectContaining({ name: "SenderCertError", code: "SENDER_CERT_MALFORMED" }),
      );
    }
  });

  it("refuses a sealed_at that is not a canonical decimal", () => {
    for (const bad of ["01", "-1", "1.5", "", "99999999999999999999"]) {
      expect(() =>
        openLayer(
          layerWith([
            ["1", cert],
            ["2", new TextEncoder().encode(bad)],
          ]),
          "content",
        ),
      ).toThrow(SenderCertError);
    }
  });
});
