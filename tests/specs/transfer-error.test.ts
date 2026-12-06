/**
 * A failed transfer is said simply.
 *
 * Sending a token with no ETH for gas showed the wallet SDK's own message —
 * "Insufficient native token balance. Required: 4936990522485, Available: 0" —
 * amounts in base units the user cannot act on. The cause is now named in
 * words, read by the error's class (@rootwallet-io/root-core) and by what was sent:
 * the same class means "no coin for the fee" for a token or an NFT, and
 * "amount plus fee is more than you have" for the coin itself (Max).
 */
import { ERROR_CODES, humanizeTransferError, isWrongWalletPassword } from "@/shared/errorMessages";

/** Errors shaped as @rootwallet-io/root(-core) 0.9 throws them. */
function sdkError(name: string, message: string): Error {
  const e = new Error(message);
  e.name = name;
  return e;
}
const noNative = sdkError(
  "InsufficientBalanceError",
  "Insufficient native token balance. Required: 4936990522485, Available: 0",
);

it("sending a token: names the coin the network fee needs", () => {
  const fe = humanizeTransferError(noNative, { asset: "token", feeSymbol: "ETH" });
  // MUTATION: passing the SDK message through shows base units again.
  expect(fe).toEqual({
    message: "You need some ETH in this wallet to pay the network fee.",
    code: "WALLET-021",
  });
  expect(fe.message).not.toMatch(/\d{6,}/);
});

it("sending the coin itself: the fee does not fit beside the amount", () => {
  // MUTATION: "you need some SOL" to someone holding 2 SOL who tapped Max.
  expect(humanizeTransferError(noNative, { asset: "native", feeSymbol: "SOL" })).toEqual({
    message: "Not enough SOL left to pay the network fee. Send a little less.",
    code: "WALLET-023",
  });
});

it("reads a gas shortage from the RPC the same way", () => {
  // An RPC "insufficient balance", which the SDK raises as this class.
  const gas = sdkError("InsufficientGasError", "insufficient balance for transfer");
  expect(humanizeTransferError(gas, { asset: "nft", feeSymbol: "ETH" }).code).toBe("WALLET-021");
  const raw = new Error("insufficient funds for gas * price + value");
  expect(humanizeTransferError(raw, { asset: "token", feeSymbol: null })).toEqual({
    message: "You need some of this network's coin in this wallet to pay the network fee.",
    code: "WALLET-021",
  });
});

it("reads Solana's lamport shortage, which has no class of its own", () => {
  const sol = new Error("Transfer: insufficient lamports 1000, need 5000");
  expect(humanizeTransferError(sol, { asset: "native", feeSymbol: "SOL" }).code).toBe("WALLET-023");
});

/** A Bitcoin shortfall as root-core 0.3 raises it (BitcoinInsufficientFundsError). */
function btcShort(unconfirmedCount: number): Error {
  const e = sdkError(
    "BitcoinInsufficientFundsError",
    "Insufficient funds: 150000 sat available, with no unconfirmed outputs pending.",
  );
  return Object.assign(e, { unconfirmedCount, unconfirmedSats: unconfirmedCount ? 90000n : 0n });
}

it("Bitcoin short of the fee: send a little less", () => {
  // MUTATION: it fell to the generic retryable "Couldn't send".
  expect(humanizeTransferError(btcShort(0), { asset: "native", feeSymbol: "BTC" })).toEqual({
    message: "Not enough BTC left to pay the network fee. Send a little less.",
    code: "WALLET-023",
  });
});

it("Bitcoin short only because change is still confirming: wait, not less", () => {
  // MUTATION: "send a little less" to someone whose coins are on their way back.
  expect(humanizeTransferError(btcShort(1), { asset: "native", feeSymbol: "BTC" }).code).toBe(
    "WALLET-025",
  );
});

it("a Bitcoin amount below dust says to send more", () => {
  const dust = sdkError(
    "BitcoinDustOutputError",
    "Bitcoin recipient output of 100 sat is at or below the dust threshold of 545 sat.",
  );
  expect(humanizeTransferError(dust, { asset: "native", feeSymbol: "BTC" }).code).toBe(
    "WALLET-026",
  );
});

/** An SDKError as @rootwallet-io/root 0.3 raises it: name "SDKError", a code. */
function sdkCoded(code: string): Error {
  return Object.assign(sdkError("SDKError", `refused: ${code}`), { code });
}

it("token decimals unreadable: nothing was sent, try again", () => {
  // MUTATION: read as a generic failure, or as the amount being wrong.
  expect(
    humanizeTransferError(sdkCoded("TOKEN_METADATA_UNAVAILABLE"), {
      asset: "token",
      feeSymbol: "ETH",
    }),
  ).toEqual({
    message: "Couldn't read this token's details, so nothing was sent. Try again in a moment.",
    code: "WALLET-027",
    retryable: true,
  });
});

it("an amount the SDK refuses by form is named, not retried", () => {
  expect(
    humanizeTransferError(sdkCoded("INVALID_AMOUNT"), { asset: "token", feeSymbol: "SOL" }),
  ).toEqual({ message: "That amount can't be sent for this token.", code: "WALLET-028" });
  // Another SDKError code is not mistaken for one of these.
  expect(
    humanizeTransferError(sdkCoded("CHAIN_NOT_SUPPORTED"), { asset: "token", feeSymbol: "SOL" })
      .code,
  ).toBe("WALLET-002");
});

it("tells the asset being short apart from the fee", () => {
  const token = sdkError("TokenError", "Insufficient token balance. Required: 5, Available: 1");
  // MUTATION: an asset shortage read as a missing fee coin.
  expect(humanizeTransferError(token, { asset: "token", feeSymbol: "SOL" })).toEqual({
    message: "You don't have enough for this amount.",
    code: "WALLET-022",
  });
  const nft = sdkError("NFTError", "Insufficient NFT balance");
  expect(humanizeTransferError(nft, { asset: "nft", feeSymbol: "ETH" })).toEqual({
    message: "You no longer hold this NFT.",
    code: "WALLET-024",
  });
});

it("reads the class, not the wording: a symbol in the SDK message changes nothing", () => {
  const named = sdkError("InsufficientBalanceError", "Insufficient ETH balance");
  expect(humanizeTransferError(named, { asset: "token", feeSymbol: "ETH" }).code).toBe(
    "WALLET-021",
  );
});

it("falls to the plain retry message for anything else, with the site's code", () => {
  const other = new Error("execution reverted: 0x1234");
  expect(humanizeTransferError(other, { asset: "token", feeSymbol: "ETH" })).toEqual({
    message: "Couldn't send. Check the amount and network, then try again.",
    code: "WALLET-002",
    retryable: true,
  });
  expect(
    humanizeTransferError(new Error("boom"), { asset: "nft", feeSymbol: "SOL" }, "WALLET-001").code,
  ).toBe("WALLET-001");
});

describe("a wrong wallet password (wallet SDK 0.3)", () => {
  it("is read by name and code, from whichever copy of the class threw it", () => {
    // @rootwallet-io/root/react bundles its own SDKError: an instanceof check against
    // the root entry's class never matches what the provider's wallet throws.
    // MUTATION: `err instanceof SDKError` — this error is no instance of it.
    const fromReactBundle = Object.assign(
      new Error("unlock(password) is not this wallet's password."),
      {
        name: "SDKError",
        code: "INCORRECT_PASSWORD",
      },
    );
    expect(isWrongWalletPassword(fromReactBundle)).toBe(true);
  });

  it("is not another SDK refusal, nor the old wording", () => {
    const malformed = Object.assign(new Error("password too short"), {
      name: "SDKError",
      code: "INVALID_PASSWORD",
    });
    expect(isWrongWalletPassword(malformed)).toBe(false);
    expect(isWrongWalletPassword(new Error("wrong password"))).toBe(false);
    expect(isWrongWalletPassword(undefined)).toBe(false);
  });
});

describe("a send that may have gone out never says 'try again' (wallet SDK 0.3)", () => {
  /** root-core 0.3's errors after the broadcast: a class name and the txid. */
  function after(name: string): Error {
    return Object.assign(sdkError(name, `${name}: 5f1e…`), { txId: "5f1e" });
  }
  /** root-core's Bitcoin HTTP error keeps url / status off the logs. */
  function btcHttp(status: number, url: string): Error {
    const e = sdkError("BitcoinHttpError", `Bitcoin API error (${status})`);
    Object.defineProperty(e, "status", { value: status, enumerable: false });
    Object.defineProperty(e, "url", { value: url, enumerable: false });
    return e;
  }
  const TX = "https://gateway/v1/invoke/ns/rpc-btc-http/tx";

  it("a broadcast whose answer was lost, on any chain: outcome unknown, not retryable", () => {
    for (const feeSymbol of ["BTC", "ETH", "SOL"]) {
      for (const asset of ["native", "token"] as const) {
        const fe = humanizeTransferError(after("BroadcastOutcomeUnknownError"), {
          asset,
          feeSymbol,
        });
        // MUTATION: the plain retry message — "try again" pays the friend twice.
        expect(fe.code).toBe("WALLET-030");
        expect(fe.retryable).toBeUndefined();
      }
    }
    // It left, and following it failed: it may still land.
    expect(
      humanizeTransferError(after("SendTrackingError"), { asset: "native", feeSymbol: "SOL" }).code,
    ).toBe("WALLET-030");
  });

  it("our gateway's timeout on the Bitcoin broadcast (408, 429) is unknown too", () => {
    // The gateway reports a function that ran out of time as 429 RATE_LIMITED;
    // the SDK reads a 4xx as a refusal, which it is not here.
    for (const status of [408, 429]) {
      expect(
        humanizeTransferError(btcHttp(status, TX), { asset: "native", feeSymbol: "BTC" }).code,
      ).toBe("WALLET-030");
    }
    // A refusal of the broadcast, or a read's failure, sent nothing: a plain retry.
    expect(
      humanizeTransferError(btcHttp(400, TX), { asset: "native", feeSymbol: "BTC" }).code,
    ).toBe("WALLET-002");
    expect(
      humanizeTransferError(btcHttp(429, TX.replace(/\/tx$/, "/address/bc1q/utxo")), {
        asset: "native",
        feeSymbol: "BTC",
      }).code,
    ).toBe("WALLET-002");
  });

  it("still pending after the SDK's wait: sent, do not send again", () => {
    expect(
      humanizeTransferError(after("SendStillPendingError"), { asset: "native", feeSymbol: "SOL" }),
    ).toEqual({
      message: "This payment was sent and hasn't confirmed yet. Don't send it again.",
      code: "WALLET-037",
    });
  });

  it("dropped: nothing was spent, sending again is safe", () => {
    expect(
      humanizeTransferError(after("SendDroppedError"), { asset: "token", feeSymbol: "ETH" }),
    ).toMatchObject({ code: "WALLET-038", retryable: true });
  });

  it("a plain error is not called unknown: the SDK names a broadcast it lost", () => {
    // MUTATION: every unrecognised failure called "unknown" would scare the user
    // off a send that never happened (0.200's guess, now the SDK's judgement).
    expect(
      humanizeTransferError(new Error("Malformed response"), { asset: "native", feeSymbol: "BTC" })
        .code,
    ).toBe("WALLET-002");
  });
});

describe("Solana rent and the quote a send is held to (wallet SDK 0.3)", () => {
  function rent(party: "sender" | "recipient"): Error {
    return Object.assign(sdkError("SolanaRentError", "rent"), {
      party,
      lamports: 1000n,
      minimum: 890880n,
    });
  }

  it("names the rent-exempt minimum in SOL, for the sender and for a new recipient", () => {
    expect(humanizeTransferError(rent("sender"), { asset: "native", feeSymbol: "SOL" })).toEqual({
      message: "Solana keeps 0.00089088 SOL in every account. Send a little less, or use Max.",
      code: "WALLET-039",
    });
    expect(humanizeTransferError(rent("recipient"), { asset: "native", feeSymbol: "SOL" })).toEqual(
      {
        message:
          "This address has no Solana account yet, so it must receive at least 0.00089088 SOL.",
        code: "WALLET-040",
      },
    );
  });

  it("a cost that changed since the confirmation: nothing sent, by name", () => {
    expect(
      humanizeTransferError(sdkCoded("QUOTE_CHANGED"), { asset: "native", feeSymbol: "BTC" }),
    ).toEqual({
      message:
        "The network fee changed, so nothing was sent. Check the new cost and confirm again.",
      code: "WALLET-041",
    });
    expect(
      humanizeTransferError(sdkCoded("QUOTE_MISMATCH"), { asset: "token", feeSymbol: "SOL" }).code,
    ).toBe("WALLET-042");
  });
});

/** An error with a `code`, shaped as root-core 0.3.2 builds it. */
function coded(name: string, code: string, message: string, cause?: unknown): Error {
  const e = new Error(message, cause === undefined ? undefined : { cause }) as Error & {
    code: string;
  };
  e.name = name;
  e.code = code;
  return e;
}

describe("refusals the SDK makes before anything is sent, each by its own code", () => {
  // root-core 0.9.3 quotes the recipient's Token-2022 account
  // and refuses only a mint whose extensions it cannot size that account for.
  const token2022 = coded(
    "SPLTokenError",
    "SPL_TOKEN_BUILD_FAILED",
    "Could not size the recipient's Token-2022 token account: This token's mint uses Token-2022 extension 99, which this wallet cannot size a token account for",
  );

  it("a Token-2022 mint the SDK cannot size a new holder's account for, on Max and on the send, no retry", () => {
    const expected = {
      message: "This token can't be sent to someone who doesn't hold it yet. Nothing was sent.",
      code: "WALLET-046",
    };
    // MUTATION: the isToken2022RecipientUnquotable branch removed — Max says WALLET-044 "Try again".
    expect(
      humanizeTransferError(token2022, { asset: "token", feeSymbol: "SOL" }, "WALLET-044"),
    ).toEqual(expected);
    expect(humanizeTransferError(token2022, { asset: "token", feeSymbol: "SOL" })).toEqual(
      expected,
    );
    // Another SPL_TOKEN_BUILD_FAILED (a non-transferable mint) is not this one.
    const other = coded(
      "SPLTokenError",
      "SPL_TOKEN_BUILD_FAILED",
      "This token is non-transferable",
    );
    expect(humanizeTransferError(other, { asset: "token", feeSymbol: "SOL" }).code).not.toBe(
      "WALLET-046",
    );
    // The mint account not read is the same code and a retry can cure it: not final.
    const unread = coded(
      "SPLTokenError",
      "SPL_TOKEN_BUILD_FAILED",
      "Could not size the recipient's Token-2022 token account: the mint account could not be read",
    );
    const fe = humanizeTransferError(unread, { asset: "token", feeSymbol: "SOL" });
    expect(fe.code).not.toBe("WALLET-046");
    expect(fe.retryable).toBe(true);
  });

  it("the node refuses the coin's send for funds — amount plus fee, nothing sent", () => {
    const ethers = Object.assign(new Error("insufficient funds for intrinsic transaction cost"), {
      code: "INSUFFICIENT_FUNDS",
    });
    const byCode = coded(
      "TransactionError",
      "SEND_TRANSACTION_ERROR",
      "Failed to send transaction: insufficient funds",
      ethers,
    );
    const byText = coded(
      "TransactionError",
      "SEND_TRANSACTION_ERROR",
      "Failed to send transaction: insufficient funds for intrinsic transaction cost",
    );
    const expected = {
      message:
        "The amount plus the network fee is more than your balance. Nothing was sent. Lower the amount and try again.",
      code: "WALLET-047",
    };
    // MUTATION: the isNodeFundsRefusal branch removed — "Transfer failed" with the generic code.
    expect(humanizeTransferError(byCode, { asset: "native", feeSymbol: "ETH" })).toEqual(expected);
    expect(humanizeTransferError(byText, { asset: "native", feeSymbol: "ETH" })).toEqual(expected);
    // A token send refused the same way lacks the coin for the fee.
    expect(humanizeTransferError(byCode, { asset: "token", feeSymbol: "ETH" }).code).toBe(
      "WALLET-021",
    );
    // Another broadcast refusal is not this one.
    const nonce = coded(
      "TransactionError",
      "SEND_TRANSACTION_ERROR",
      "Failed to send transaction: nonce too low",
    );
    expect(humanizeTransferError(nonce, { asset: "native", feeSymbol: "ETH" }).code).not.toBe(
      "WALLET-047",
    );
  });

  it("an NFT the SDK cannot build a transfer for", () => {
    const sdkWrapped = (inner: Error) => {
      const e = new Error(`NFT transfer failed: ${inner.message}`) as Error & {
        code: string;
        details: unknown;
      };
      e.name = "SDKError";
      e.code = "TRANSACTION_FAILED";
      e.details = inner;
      return e;
    };
    const expected = {
      message: "This NFT can't be sent from AnChat yet. Nothing was sent.",
      code: "WALLET-048",
    };
    for (const code of ["METAPLEX_COMPRESSED_TRANSFER_FAILED", "METAPLEX_BUILD_FAILED"]) {
      const err = sdkWrapped(coded("MetaplexError", code, "Failed to build"));
      // MUTATION: the isNftBuildFailure branch removed — "Send failed" WALLET-001.
      expect(humanizeTransferError(err, { asset: "nft", feeSymbol: "SOL" }, "WALLET-001")).toEqual(
        expected,
      );
    }
    const notFound = sdkWrapped(coded("MetaplexError", "METAPLEX_NFT_NOT_FOUND", "not found"));
    expect(
      humanizeTransferError(notFound, { asset: "nft", feeSymbol: "SOL" }, "WALLET-001").code,
    ).not.toBe("WALLET-048");
    // MUTATION: the 0.9.3 name kept — the renamed code reads as "Couldn't send" and is retried.
    const oldName = sdkWrapped(
      coded("MetaplexError", "METAPLEX_COMPRESSED_TRANSFER_UNSUPPORTED", "Failed to build"),
    );
    expect(
      humanizeTransferError(oldName, { asset: "nft", feeSymbol: "SOL" }, "WALLET-001").code,
    ).not.toBe("WALLET-048");
  });

  it("an RPC without NFT lookup (DAS) is its own refusal; a lookup that failed by the network keeps the connection wording", () => {
    const sdkWrapped = (inner: Error) => {
      const e = new Error(`NFT transfer failed: ${inner.message}`) as Error & {
        code: string;
        details: unknown;
      };
      e.name = "SDKError";
      e.code = "TRANSACTION_FAILED";
      e.details = inner;
      return e;
    };
    const das = sdkWrapped(coded("MetaplexError", "METAPLEX_DAS_UNAVAILABLE", "no DAS"));
    // MUTATION: the DAS branch removed — a refusal that cannot change reads as retryable.
    expect(humanizeTransferError(das, { asset: "nft", feeSymbol: "SOL" }, "WALLET-001")).toEqual({
      message:
        "This network can't look up this NFT, so it can't be sent from here. Nothing was sent.",
      code: "WALLET-049",
    });
    const fetch = sdkWrapped(coded("MetaplexError", "METAPLEX_FETCH_FAILED", "DAS lookup failed"));
    const got = humanizeTransferError(fetch, { asset: "nft", feeSymbol: "SOL" }, "WALLET-001");
    // MUTATION: FETCH_FAILED added to the build failures — a passing outage reads as final.
    expect(["WALLET-048", "WALLET-049"]).not.toContain(got.code);
    expect(got.retryable).toBe(true);
  });

  it("each new code is in the catalogue", () => {
    for (const code of ["WALLET-046", "WALLET-047", "WALLET-048", "WALLET-049"]) {
      expect(ERROR_CODES[code]).toEqual({ summary: expect.any(String), where: expect.any(String) });
    }
  });
});
