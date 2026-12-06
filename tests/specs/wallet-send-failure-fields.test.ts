/**
 * A send's failure keeps the error that stopped it.
 *
 * A compressed NFT's send failed on the Pixel and the log said only
 * `SDKError` / `TRANSACTION_FAILED`: the SDK's `MetaplexError` and the umi or
 * web3.js throw under it were dropped, so the SDK's fault and a module the
 * bundle could not evaluate read the same. The log now takes every level's name
 * and code and the innermost message, masked.
 */
import { maskChainValues, sendFailureFields } from "@/features/wallet/sendFailureFields";

function coded(name: string, code: string, message: string, inner?: Error): Error {
  const e = new Error(message) as Error & { code: string; details?: unknown };
  e.name = name;
  e.code = code;
  if (inner) e.details = inner;
  return e;
}

const ASSET = "GraUjrFEA5J4n25cX3pxZ2QNdZGjKkB2wyCWpVCGLdXP";

describe("sendFailureFields", () => {
  it("follows the SDK's wrapping down to the error that failed", () => {
    const root = new TypeError(`Cannot read property 'getAssetProof' of undefined (${ASSET})`);
    const metaplex = coded(
      "MetaplexError",
      "METAPLEX_COMPRESSED_TRANSFER_FAILED",
      "Failed to build compressed NFT (cNFT) transfer",
      root,
    );
    const sdk = coded("SDKError", "TRANSACTION_FAILED", "NFT transfer failed", metaplex);
    // MUTATION: the walk removed — causes [] and the outer message.
    expect(sendFailureFields(sdk)).toEqual({
      name: "SDKError",
      code: "TRANSACTION_FAILED",
      causes: [
        { name: "MetaplexError", code: "METAPLEX_COMPRESSED_TRANSFER_FAILED" },
        { name: "TypeError", code: null },
      ],
      innermost_message: "Cannot read property 'getAssetProof' of undefined (<b58>)",
    });
  });

  it("follows a standard `cause` too", () => {
    const inner = new Error("module evaluation failed");
    const outer = new Error("wrapped", { cause: inner });
    expect(sendFailureFields(outer).causes).toEqual([{ name: "Error", code: null }]);
    expect(sendFailureFields(outer).innermost_message).toBe("module evaluation failed");
  });

  it("an unwrapped error is its own innermost", () => {
    const f = sendFailureFields(
      coded("TransactionError", "SEND_TRANSACTION_ERROR", "nonce too low"),
    );
    expect(f.causes).toEqual([]);
    expect(f.innermost_message).toBe("nonce too low");
  });

  it("a cycle ends", () => {
    const a = coded("A", "A1", "a") as Error & { details?: unknown };
    const b = coded("B", "B1", "b", a);
    a.details = b;
    expect(sendFailureFields(a).causes.length).toBe(5);
  });

  it("a thrown non-error is named by its type, with nothing under it", () => {
    expect(sendFailureFields("boom")).toEqual({
      name: "string",
      code: null,
      causes: [],
      innermost_message: null,
    });
  });

  it("masks addresses, signatures and hashes", () => {
    const evm = "0x" + "ab".repeat(20);
    const sig = "5".repeat(88);
    // MUTATION: either replace removed — the value reaches the log.
    expect(maskChainValues(`to ${ASSET} from ${evm} sig ${sig}`)).toBe(
      "to <b58> from 0x… sig <b58>",
    );
    expect(maskChainValues("insufficient lamports 5000")).toBe("insufficient lamports 5000");
  });
});
