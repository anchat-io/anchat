/**
 * secrets-catalog — every function secret the serverless code reads, by where
 * its value comes from (docs/run-your-own.md), and the one name the source holds
 * for itself. `tests/specs/secrets-generate.test.ts` holds GENERATED, LISTS and
 * OPTIONAL, together, equal to what the functions read (infisical-lib
 * `readNames`): a new secret has a place here, or the spec fails.
 *
 * - GENERATED: random bytes the operator draws (`pnpm secrets:generate`), each 32
 *   bytes as 64 lowercase hex characters, the form every reader checks
 *   (oramahost: usertag.go, tiercert.go, introtokens.go, glogcred.go,
 *   mailboxrefund.go; the pin scripts' parsers). `permanent`: losing or changing
 *   it breaks data the namespace already holds, so it is backed up and never
 *   rotated. `pin`: the script that pins its public half in the config overlay's keys/.
 * - FROM_NAMESPACE: what the operator's Orama namespace gives them, kept in the
 *   source to say which namespace it is for. No function reads it, and no sync
 *   sets it: secrets-sync and the pin scripts hold it to their target's gateway.
 * - LISTS: a value with a meaning of its own, written by the generator.
 * - OPTIONAL: a third party's credential. Empty means "not configured": the
 *   sync does not set it, and the feature named here is off (`without` says how
 *   it answers). `requires`: the optional secrets a feature needs WITH this one;
 *   setting it without them is refused by the sync (`missingCompanions`). Every
 *   other secret is required.
 *
 * Names and descriptions only: nothing here holds a value.
 */

const GENERATED = {
  USERNAME_PEPPER: {
    permanent: true,
    use: "the username and pair-code tags, and the directory key derived from it",
    pin: "pnpm directory-keys",
  },
  MAILBOX_REFUND_KEY: {
    permanent: true,
    use: "the per-door storage counters of the mailboxes",
    pin: null,
  },
  TIER_CERT_SEED: {
    permanent: false,
    use: "signs the 7-day tier certificates; a new seed means pinning again",
    pin: "pnpm tier-keys",
  },
  INTRO_OPRF_SEED: {
    permanent: false,
    use: "the intro, lookup and device-link tokens; a new seed means pinning again",
    pin: "pnpm token-keys --family intro",
  },
  GLOG_OPRF_SEED: {
    permanent: false,
    use: "the group log's write and read tokens; a new seed means pinning again",
    pin: "pnpm token-keys --family glog",
  },
  GLOG_RECEIPT_KEY: {
    permanent: false,
    use: "signs the group log's receipts; a new key means pinning again",
    pin: "pnpm glog-receipt-key",
  },
};

/** The bytes of every generated secret, and its form. */
const GENERATED_BYTES = 32;
const GENERATED_FORM = /^[0-9a-f]{64}$/;

const FROM_NAMESPACE = {
  NAMESPACE_GATEWAY_URL:
    "your namespace's gateway, https://ns-<namespace>.<network base domain>: it names the namespace this source is for, and is never set as a function secret",
};

const LISTS = {
  NFT_TIER_COLLECTIONS: {
    value: "[]",
    use: 'the NFT collections that grant Premium or VIP, [{"collection":"<base58>","tier":"VIP"}]; [] grants none',
  },
};

const OPTIONAL = {
  HELIUS_API_KEY: {
    feature: "the Solana wallet, NFT avatars, NFT tiers and the APK's crypto pay",
    without:
      "every call that needs it answers NAMESPACE_MISCONFIGURED helius_api_key_missing, before any budget is charged (a raw-HTTP proxy with status 403)",
  },
  ALCHEMY_API_KEY: {
    feature: "the EVM wallet",
    without:
      "every call that needs it answers NAMESPACE_MISCONFIGURED alchemy_api_key_missing, before any budget is charged (a raw-HTTP proxy with status 403)",
  },
  BLOCKSTREAM_CLIENT_ID: {
    feature: "the Bitcoin wallet (with BLOCKSTREAM_CLIENT_SECRET)",
    without:
      "the Bitcoin calls answer NAMESPACE_MISCONFIGURED blockstream_credentials_missing (status 403), before any budget is charged",
    requires: ["BLOCKSTREAM_CLIENT_SECRET"],
  },
  BLOCKSTREAM_CLIENT_SECRET: {
    feature: "the Bitcoin wallet (with BLOCKSTREAM_CLIENT_ID)",
    without:
      "the Bitcoin calls answer NAMESPACE_MISCONFIGURED blockstream_credentials_missing (status 403), before any budget is charged",
    requires: ["BLOCKSTREAM_CLIENT_ID"],
  },
  APPLE_IAP_ISSUER_ID: {
    feature: "App Store billing",
    without: "the Apple store calls answer NAMESPACE_MISCONFIGURED",
  },
  APPLE_IAP_KEY_ID: {
    feature: "App Store billing",
    without: "the Apple store calls answer NAMESPACE_MISCONFIGURED",
  },
  APPLE_IAP_KEY_P8: {
    feature: "App Store billing",
    without: "the Apple store calls answer NAMESPACE_MISCONFIGURED",
  },
  APPLE_BUNDLE_ID: {
    feature: "App Store billing",
    without: "the Apple store calls answer NAMESPACE_MISCONFIGURED",
  },
  APPLE_ENVIRONMENT: {
    feature: "App Store billing (sandbox or production)",
    without: "the Apple store calls answer NAMESPACE_MISCONFIGURED",
  },
  GOOGLE_PLAY_SERVICE_ACCOUNT_JSON: {
    feature: "Google Play billing",
    without: "the Google store calls answer NAMESPACE_MISCONFIGURED",
  },
  GOOGLE_PLAY_PACKAGE: {
    feature: "Google Play billing",
    without: "the Google store calls answer NAMESPACE_MISCONFIGURED",
  },
  GOOGLE_RTDN_SUBSCRIPTION: {
    feature: "Google Play billing",
    without: "the Google store calls answer NAMESPACE_MISCONFIGURED",
  },
  CRYPTO_TREASURY_WALLET: {
    feature:
      "crypto pay in the APK (the receiving Solana address; the confirm reads the chain through HELIUS_API_KEY)",
    without: "a crypto quote answers NAMESPACE_MISCONFIGURED crypto_treasury_unconfigured",
    // A quote without the confirm's chain read would ask for a payment no confirm
    // can credit: the quote refuses it (helius_api_key_missing), and the sync
    // refuses the pair half-set.
    requires: ["HELIUS_API_KEY"],
  },
};

/**
 * The optional secrets `secrets` gives a value whose companions (`requires`) it
 * leaves empty or unnamed: a feature half-configured, which the sync refuses.
 * Names only, never a value.
 */
function missingCompanions(secrets) {
  const problems = [];
  for (const [name, spec] of Object.entries(OPTIONAL)) {
    if ((secrets.get(name) ?? "") === "") continue;
    for (const needed of spec.requires ?? []) {
      if ((secrets.get(needed) ?? "") === "") {
        problems.push(
          `${name}: set without ${needed}, which ${spec.feature.split(" (")[0]} needs too`,
        );
      }
    }
  }
  return problems;
}

module.exports = {
  missingCompanions,
  GENERATED,
  GENERATED_BYTES,
  GENERATED_FORM,
  FROM_NAMESPACE,
  LISTS,
  OPTIONAL,
};
