# Run your own AnChat

This guide takes you from a clone of this repository to a development build of the app talking to **your own** Orama namespace. You need none of our secrets. The repository names no environment: no namespace, gateway, app id or pinned key. Everything that names yours lives in your **config overlay** (step 0).

Three facts shape the setup:

- **The app holds no key.** It needs a namespace gateway URL, a namespace name and an ntfy URL ([.env.example](../.env.example)). You point it at your namespace.
- **The server needs secrets, and most of them you generate.** The seeds and keys are random bytes you draw once. Third-party credentials (wallet RPC providers, store billing, crypto pay) are optional. A feature whose credential is missing is switched off and says so.
- **Public keys are pinned in the app, by network and namespace.** The overlay's `keys/*.json` map each `<network>/<namespace>` to the public halves of its keys (the same namespace name can exist on two networks, so a name alone is never a key). The pin scripts write your namespace's entries there, and the build carries them.

> **Licence.** The app is AGPL-3.0. The server (`serverless/`, the server database schema and migrations, and the server scripts [REUSE.toml](../REUSE.toml) lists) is under the [Business Source License 1.1](../serverless/LICENSE). It lets you copy, modify and redistribute the server and make **non-production use** of it: build it, test it, audit it, run a development namespace like the one this guide sets up. It does not let you run the server in production. Each server version becomes AGPL-3.0 four years after it is published; before that, production use needs a commercial licence from the licensor named in that file. See the [README](../README.md#licence) and [TRADEMARKS.md](../legal/TRADEMARKS.md). A fork that ships an app uses its own name, icon and app id (step 0).
>
> The overlay also has places for a production variant and release builds (`.env.prod`, `release-signing.json`, `releases/`). They configure the app. They do not change what the server's licence allows.

## What you need

- Node 22.23.4 (the version in [.nvmrc](../.nvmrc)) and pnpm 10.34.9 (the version `packageManager` in [package.json](../package.json) names; Corepack picks it up). Run `pnpm install`, then `cd tests && pnpm install`: the pin scripts and `pnpm config:check` use the tests package.
- The Orama CLI (`orama`), at the release your network runs. The scripts need one that has `orama network current --json` and `orama auth whoami`.
- Go 1.27 (every `serverless/*/go.mod` says so; CI runs 1.27.4) and TinyGo. They build the functions (`tinygo build -target wasi -no-debug`) and run the migrate function's smoke test. The repository pins no TinyGo version; the newest release its source names is 0.44.
- Rust, through rustup. The crypto core is built with Rust 1.94.0, which [native/crypto-core/rust-toolchain.toml](../native/crypto-core/rust-toolchain.toml) pins with the phone targets, so rustup installs it on first use. `pnpm config:check` and every app build need the core.
- Xcode for iOS, or the Android SDK for Android. The Android build of the crypto core also needs the Android NDK 27.1.12297006 and cargo-ndk 4.1.2 (`scripts/crypto-core-build.mjs` names what is missing). [VERIFY_BUILD.md](VERIFY_BUILD.md) ("The pinned toolchain") lists the rest of the app's build tools.
- A vault for your secrets: a password manager, a secrets manager, or an encrypted file. The scripts read a dotenv file or an Infisical environment. Any vault that can produce a file or set environment variables for one process works.

Every command below that acts on the namespace needs the namespace's **admin key** in `ORAMA_TOKEN` for that one process. Have your vault set it, for example with `<vault> run -- pnpm …`. Never store the key on disk or type it into a shell. Every such command takes its target as `--deployment <name>` (a deployment your overlay's `deployments.json` names, step 0) or spelled out as `--network <network> --namespace <namespace>` (the CLI's name for the network). It refuses (exit 2) unless the CLI points at that network (`orama network use`), the key in `ORAMA_TOKEN` is an admin key (`orama_sk_…`) with the role owner or admin in exactly that namespace, none of `ORAMA_API_URL`, `ORAMA_GATEWAY_URL` or `ORAMA_GATEWAY` is set, and the network's gateway host is one your overlay's `networks.json` names (step 1).

## 0. The config overlay

Everything that names your deployment is read from one directory, `config.local/` at the repository root, or the directory `ANCHAT_CONFIG_DIR` names. It is gitignored: never commit it. Keep it in your own private repository or vault. One module reads it for every script ([scripts/deployment-config.cjs](../scripts/deployment-config.cjs)), and `app.config.js` and Metro read it for every build. A file that is missing stops the build or the script with its path and how to make it. There is no built-in value to fall back to.

Start from the example. Its values are all fake but well formed, so a copy passes `pnpm config:check` until you replace them; the app's env files are written by `pnpm env:pull` (step 9):

```bash
cp -R config.example config.local
```

| File | What it holds | How you make it |
|---|---|---|
| `app-identity.json` | `app_id` (your production id, reverse-DNS; the development build is `<app_id>.dev`), `app_store_id`, `link_host` (the https host of your group links, whose universal links and App Links the app claims and whose links it makes), `apple_team_id` and `firebase_project_development` / `firebase_project_production` (the release builds), each `null` where you have none | By hand (below) |
| `networks.json` | `{ "networks": { "<name>": "<host>" }, "variants": { "development": "<name>", "production": "<name>" } }`: the Orama networks your gateways are on (a gateway belongs to a network when its host is the network's host or under it) and the one each app variant talks to. The two variants must be on two different networks, and no network's host may be under another's. The app bundles it: a variant pointed at the other network's gateway is refused at build and at launch | By hand (step 1) |
| `deployments.json` | Named targets for the operator scripts: each `cli_network` (the CLI's name for the network), `network`, `namespace`, `variant`, `secrets` (`infisical:<env>` or `null`), `infisical_project`, `firebase_project`, each `null` where there is none (`secrets` and `infisical_project` go together); and, optionally, `releases`, the deployment each variant's release builds serve | By hand (step 1) |
| `.env.dev`, `.env.prod` | The app's gateway, namespace and ntfy host per variant | `pnpm env:pull` (step 9) |
| `keys/directoryKeys.json`, `keys/introKeys.json`, `keys/glogKeys.json`, `keys/glogReceiptKeys.json`, `keys/tierKeys.json`, `keys/reportKeys.json` | The public halves of your namespace's keys, keyed `<network>/<namespace>` | The pin scripts (step 8) |
| `namespace-keys.json` | The namespace keys you own, per `<network>/<namespace>`: label, purpose and where the value lives, never the value | By hand (step 11) |
| `development-only.json` | `{ "namespace": "<network>/<namespace>" }`: the one namespace where the development-only functions may exist (the tier switch for testing), or `null` for none. A namespace named here must be on the development variant's network, be the namespace of a development deployment in `deployments.json` and of no production one, and be the one `.env.dev` names once that file exists (and not `.env.prod`'s). Otherwise every deploy and guard run refuses | By hand (step 1) |
| `attestation-policy.json` | Your device attestation policy per variant: Apple team id, bundle id, Android package, signing certificate digests | By hand (step 7) |
| `release-signing.json` | The SHA-256 of your production APK key and Play upload key (`production.direct.cert_digest`, `production.play.upload_cert_digest`): the keystores a release build is held to | By hand (release builds only) |
| `releases/builds.json` | The production builds you released, per channel, so no build number is reused | `pnpm release:check` (release builds only) |
| `google-services.dev.json`, `google-services.prod.json` | Your Firebase project's config, for a Google Play build only. The example has none | From the Firebase console |
| `forbidden-literals.json` | Optional. `{ "literals": [{ "value": "...", "what": "..." }] }`: values of your deployment (ids, signing digests) that your tree must never contain. `tests/specs/no-deployment-literals.test.ts` fails on any of them, in any case, and skips this check when the file is absent | By hand |

Every build checks that each `keys/*.json` holds an entry for the `<network>/<namespace>` it talks to (its gateway's network and `EXPO_PUBLIC_NAMESPACE`), and stops naming the files that do not. Name your app in `app-identity.json` before the first build. The bundle id of each variant, the extensions' App Group and keychain group and the APNs credential check (`pnpm push:apns`) all follow `app_id`. A malformed or missing field is an error. A build you distribute carries its own name and icon, as [TRADEMARKS.md](../legal/TRADEMARKS.md) asks.

Check the overlay against every reader whenever you change it:

```bash
pnpm config:check        # or ANCHAT_CONFIG_DIR=<dir> pnpm config:check
```

It holds the identity, the pinned keys (under the app's own parsers), the key manifest, the development namespace and the attestation policy, and needs the crypto core's Node binding (`pnpm crypto-core:build:node`).

**Named deployments.** Each operator script takes its target on the command line. To say it once, name it in `deployments.json`, and pass `--deployment <name>`: `scripts/with-deployment.mjs` (which `package.json` runs every operator script through) spells it out as that script's own flags (`--network`, `--namespace`, and `--variant`, the secrets source or the Firebase project where the script takes them), and refuses one also given by hand. Without `--deployment`, the explicit flags work as before. For example, with a deployment named `dev`:

```bash
<vault> run -- pnpm db:migrate --deployment dev
<vault> run -- pnpm deploy:function --deployment dev rpc-router
<vault> run -- pnpm secrets:sync --deployment dev     # only when `dev` names a `secrets` source
```

`secrets:sync` and `env:pull` take their source from the deployment's `secrets` (`infisical:<env>`). A deployment whose `secrets` is `null` is refused there: name the target with `--network`, `--namespace` and `--from-file` instead, as the steps below do.

The repository names no deployment: keep `deployments.json` with the rest of the overlay. Shell aliases for your own one-word commands belong there too.

**Builds are local.** Every build of the app, development and release, is made on a machine you control: `expo run:*` for development clients (step 10), Gradle and an Xcode archive for releases (`scripts/release-build.mjs`). The repository configures no hosted build service (`tests/specs/build-custody.test.ts`), so the overlay and the env files never leave your machine.

## 1. A namespace and its admin key

Create a namespace on an Orama network as the Orama Network documentation describes. You get:

- the namespace's name and its gateway, `https://ns-<namespace>.<network gateway host>` (the scripts build it from the network gateway's host by this rule);
- its admin key (`orama_sk_…`). Put it in your vault.

Register the network with the CLI once, and check the key:

```bash
orama network add <network> https://<network gateway>
orama network use <network>
<vault> run -- orama auth whoami        # namespace: <namespace>, role: admin
```

Mint the runtime key (`orama_rk_…`) the functions use to reclaim storage, and put its value in your vault. It is shown only once.

```bash
<vault> run -- orama namespace keys create --namespace <namespace> --scope storage --label unpin-fn
```

**Name it in the overlay.** Do this before step 4: every operator script reads these files.

- `networks.json`: name the network and the host of its gateway (the host of the URL you gave `orama network add`), and set `variants.development` to it. The name here is yours (lowercase), and it is the first half of every `<network>/<namespace>` id; it need not be the CLI's name for the network. `variants.production` must name a different network. While you only build the development variant, the example's second entry can stay.
- `deployments.json`: a development deployment with your `cli_network` (the CLI's name), `network` (the name in `networks.json`) and `namespace`.
- `development-only.json`: your `<network>/<namespace>`, or `null` (step 6).
- `namespace-keys.json`: your `<network>/<namespace>` and its keys (step 11). Remove the example's entries: an entry under a network that `networks.json` does not name is refused.

In `keys/*.json` the example's entries (`devnet/example-ns`, `testnet/example-ns`) are not yours. Step 8 adds yours beside them; remove the example's then.

## 2. Generate the secrets

```bash
pnpm secrets:generate --out ~/secure/<namespace>.env
```

This writes a dotenv file, owner-only (0600), outside the repository. It refuses a path inside the repository or in a directory that does not exist, and never overwrites an existing file. The file holds:

| Secret | Value |
|---|---|
| `USERNAME_PEPPER`, `MAILBOX_REFUND_KEY` | Random, 64 hex characters. **Permanent.** Losing or changing either one breaks data the namespace already holds: usernames and pair codes can no longer be found, and stored deposits can no longer be refunded. There is no rotation. Back them up. |
| `TIER_CERT_SEED`, `INTRO_OPRF_SEED`, `GLOG_OPRF_SEED`, `GLOG_RECEIPT_KEY` | Random, 64 hex characters. Their public halves are pinned in the app (step 8). A new value means pinning again and releasing the app. |
| `STORAGE_GATEWAY_URL`, `STORAGE_NS_API_KEY` | Empty. Fill them in: your namespace's gateway (`https://ns-<namespace>.<network gateway host>`), and the runtime key from step 1. They are required. |
| `NFT_TIER_COLLECTIONS` | `[]`: no NFT collection grants a tier. |
| The optional credentials below | Empty, each with a comment. |

The script prints the names only, never a value.

## 3. Store the file in your vault

The file is the source of truth for the namespace's secrets. Keep it in your vault, keep a backup, and delete any other copy. Anything you edit later, you edit there, then sync again.

## 4. Set the function secrets

```bash
<vault> run -- pnpm secrets:sync --network <network> --namespace <namespace> --from-file ~/secure/<namespace>.env --dry-run
<vault> run -- pnpm secrets:sync --network <network> --namespace <namespace> --from-file ~/secure/<namespace>.env
```

The sync refuses (exit 2) in any of these cases:

- the file is inside the repository;
- it does not name every secret the functions read, or it names one they do not read;
- a required secret is empty;
- `STORAGE_GATEWAY_URL` is not this namespace's gateway;
- `STORAGE_NS_API_KEY` is not a runtime key (`orama_rk_…`).

**An empty optional secret means "not configured".** The sync does not set it and prints `not configured: <NAME> — <feature> is off`. If the namespace still holds a secret that the file now leaves empty, the sync names it and stops. Either delete it yourself (`orama function secrets delete <NAME>`, which switches its feature off) or give it a value. A name missing from the file entirely is refused, because it may be a typo. Write `NAME=` to leave one unconfigured.

If you keep your secrets in Infisical, use `--from infisical:<env> --infisical-project <id>` (or set `INFISICAL_PROJECT_ID`) instead of `--from-file`. The functions' secrets are read from the `/functions` folder, and the app's values from `/app`. There is no default project.

### Optional credentials

| Secret | Feature | Without it |
|---|---|---|
| `HELIUS_API_KEY` | Solana wallet, NFT avatars, NFT tiers, the APK's crypto pay | Every call that needs it answers `NAMESPACE_MISCONFIGURED` / `helius_api_key_missing` |
| `ALCHEMY_API_KEY` | EVM wallet | Every call that needs it answers `NAMESPACE_MISCONFIGURED` / `alchemy_api_key_missing` |
| `BLOCKSTREAM_CLIENT_ID`, `BLOCKSTREAM_CLIENT_SECRET` | Bitcoin wallet (both or neither) | The Bitcoin calls answer `NAMESPACE_MISCONFIGURED` / `blockstream_credentials_missing` |
| `APPLE_IAP_ISSUER_ID`, `APPLE_IAP_KEY_ID`, `APPLE_IAP_KEY_P8`, `APPLE_BUNDLE_ID`, `APPLE_ENVIRONMENT` | App Store billing (`APPLE_ENVIRONMENT` is `sandbox` or `production`) | The Apple store calls answer `NAMESPACE_MISCONFIGURED` |
| `GOOGLE_PLAY_SERVICE_ACCOUNT_JSON`, `GOOGLE_PLAY_PACKAGE`, `GOOGLE_RTDN_SUBSCRIPTION` | Google Play billing | The Google store calls answer `NAMESPACE_MISCONFIGURED` |
| `CRYPTO_TREASURY_WALLET` | Crypto pay in the APK (the receiving Solana address). Needs `HELIUS_API_KEY` too: the confirm reads the payment through it | A crypto quote answers `NAMESPACE_MISCONFIGURED` / `crypto_treasury_unconfigured`, and `helius_api_key_missing` without Helius, so nobody pays what cannot be confirmed |

Every one of these is refused before any budget is charged. The raw-HTTP proxies (the wallet SDK's Solana, EVM and Bitcoin endpoints, `nft-verify`) answer it with status 403, never a 5xx (which the wallet reads as "a broadcast's outcome is unknown") and never a 401 (which the app answers by renewing its session and sending again). `secrets:sync` refuses a feature set by halves: `CRYPTO_TREASURY_WALLET` without `HELIUS_API_KEY`, or one Blockstream credential without the other.

Put a multi-line value, such as a PEM key or a JSON key file, in double quotes. Real line breaks are kept, and `\n`, `\"` and `\\` are read as escapes.

An unquoted value may hold no `#` and no quote: put such a value in single quotes, which are read literally.

`NFT_TIER_COLLECTIONS` is required but may stay `[]`. To grant tiers, set it to `'[{"collection":"<base58 address>","tier":"VIP"}, …]'` (in single quotes) and sync again. No deploy is needed.

## 5. Migrate the server database

```bash
pnpm db:build:server
<vault> run -- pnpm db:deploy --network <network> --namespace <namespace>
<vault> run -- pnpm db:migrate --network <network> --namespace <namespace>
<vault> run -- pnpm db:status --network <network> --namespace <namespace>     # nothing pending
```

`db:build:server` copies `db/migrations/` into the migrate function, builds it with TinyGo and runs the built function against a stub namespace (this needs Go). `db:deploy` sends that build, `db:migrate` applies what is pending, and `db:status` says where the namespace stands. The migrations are forward-only ([db/migrations/README.md](../db/migrations/README.md)).

## 6. Deploy the functions

```bash
<vault> run -- pnpm deploy:functions --network <network> --namespace <namespace>
```

This builds every function and sends each one the namespace does not already run at that build (all of them on a new namespace), four at a time, `rpc-router` first, restoring each function's triggers right after it. `--dry-run` shows the plan. The `migrate` function is never part of it: step 5 deploys it. A function listed in [serverless/development-only.json](../serverless/development-only.json) (a self-grant for testing) exists only on the namespace your overlay's `development-only.json` names, and is left out everywhere else; with `null` it is deployed nowhere. The rules for that namespace are in step 0's table: when one is broken, the deploy and the guard refuse. To deploy one function, whatever the namespace runs:

```bash
<vault> run -- pnpm deploy:function <name> --network <network> --namespace <namespace>
```

## 7. Triggers and namespace settings

```bash
<vault> run -- pnpm deploy:triggers --network <network> --namespace <namespace>
<vault> run -- pnpm webrtc:policy --network <network> --namespace <namespace>
<vault> run -- pnpm min-build --network <network> --namespace <namespace> --variant development --both 0
```

- `deploy:triggers` makes the namespace's triggers exactly [serverless/triggers.json](../serverless/triggers.json): it adds every cron and topic trigger the file lists and deletes any other. `--dry-run` shows what it would do.
- `webrtc:policy` sets the namespace's rooms to [serverless/webrtc-policy.json](../serverless/webrtc-policy.json): a room admits only a person a function admitted. Run it after the functions.
- `min-build` sets the oldest build the namespace admits, for the router and for the gateway's attestation policy. The migrations of step 5 already seed it at `0`, which admits every build, so this run changes no minimum. Without `--both` (or `--ios` and `--android`) it only prints what the namespace holds. A minimum above `BUILD_NUMBER` in `app.config.js` is refused.

When it sets a minimum, `min-build` also writes the device attestation policy from your overlay's `attestation-policy.json` for the variant named, in the mode the gateway already holds. So the file is read even when you do not attest: it names your Apple team id, your app id and your signing certificates. `pnpm attest:policy` sets the mode (`--variant development --mode off`, `monitor` or `enforce`; `--dry-run` shows the policy). Both refuse while the file names a different app from the one `app-identity.json` builds, and `enforce` is refused for React Native's public debug key.

## 8. Pin the public keys

These five pin scripts need no admin key. Each pin script reads one secret from the environment, writes only its public half into the overlay's `keys/*.json` under `<network>/<namespace>` (creating the file the first time), and never prints the secret. The network is read from the gateway of the CLI network you name, which must be the one the CLI points at (`orama network use`), and the secrets' `STORAGE_GATEWAY_URL` must be that namespace's gateway: a seed of another namespace is refused. Run them with the secrets file as the environment:

```bash
node --env-file=$HOME/secure/<namespace>.env scripts/directory-keys.mjs --network <network> --namespace <namespace>
node --env-file=$HOME/secure/<namespace>.env scripts/tier-keys.mjs --network <network> --namespace <namespace>
node --env-file=$HOME/secure/<namespace>.env scripts/token-keys.mjs --network <network> --namespace <namespace> --family intro
node --env-file=$HOME/secure/<namespace>.env scripts/token-keys.mjs --network <network> --namespace <namespace> --family glog
node --env-file=$HOME/secure/<namespace>.env scripts/glog-receipt-key.mjs --network <network> --namespace <namespace>
```

They read `USERNAME_PEPPER`, `TIER_CERT_SEED`, `INTRO_OPRF_SEED`, `GLOG_OPRF_SEED` and `GLOG_RECEIPT_KEY`. The same scripts are `pnpm directory-keys`, `pnpm tier-keys`, `pnpm token-keys` and `pnpm glog-receipt-key` (each with `--deployment <name>`) when your vault puts the secrets, `STORAGE_GATEWAY_URL` included, in the environment itself. Each exits 1 when the namespace is already pinned to another key.

The sixth pin is the report key. Its seed is the operator's own, kept beside the admin key and never with the functions' secrets, and `secrets:generate` does not draw it. Draw 32 random bytes as 64 lowercase hex characters straight into your vault as `REPORT_KEY_SEED` (`openssl rand -hex 32` prints such a value), then run this with the seed and the admin key in the environment:

```bash
<vault> run -- pnpm report-keys --network <network> --namespace <namespace>
```

The pins are public, but they name your deployment: keep them with the rest of the overlay. A build needs all six: it stops while one of the files holds no entry for its namespace (step 0). Without a pin, the app refuses that key's work for your namespace by name (for example `TIER_KEY_NOT_PINNED`, `REPORT_KEY_NOT_PINNED`).

## 9. The app's configuration

Write the app's three values to a second file outside the repository, with the names in [.env.example](../.env.example). All three need a value:

```bash
EXPO_PUBLIC_GATEWAY_BASE_URL=https://ns-<namespace>.<network domain>
EXPO_PUBLIC_NAMESPACE=<namespace>
EXPO_PUBLIC_NTFY_BASE_URL=https://<your ntfy host>
```

Then write the variant's env file from it:

```bash
<vault> run -- pnpm env:pull --network <network> --namespace <namespace> --variant development --from-file ~/secure/<namespace>-app.env
```

`env:pull` writes the overlay's `.env.dev` (owner-only). It refuses a file that does not hold exactly those three names, values that are not this namespace's own, a network that is not the development variant's in `networks.json`, and any value that looks like an Orama key: the app ships none. `app.config.js` loads only a file `env:pull` wrote, so never edit it by hand.

## 10. A debug build

The build needs steps 8 and 9 (the pins and `.env.dev`) and the crypto core, whose binaries are not committed:

```bash
pnpm crypto-core:build:android       # or crypto-core:build:ios
pnpm prebuild:android:dev:direct     # the APK; prebuild:android:dev:play for the Google Play build
pnpm android:direct                  # or android:play
```

The Google Play build also needs your overlay's `google-services.dev.json`.

`android:direct` and `android:play` sign with the debug keystore that Expo's prebuild generates. You choose it by name, and it is never a fallback. That key is React Native's public debug key: a namespace may monitor attestation with it, but never enforce. To sign with your own keystore, set `ANDROID_KEYSTORE_FILE` (a keystore outside the repository) or `ANDROID_KEYSTORE_B64`, plus `ANDROID_KEYSTORE_PASSWORD` and `ANDROID_KEY_ALIAS`, from your vault. Then run `pnpm android:signed:direct`, `pnpm android:signed:play` or `pnpm bundle:android:play`. The keystore's certificate must be one that the overlay's `attestation-policy.json` admits.

For iOS, run `pnpm crypto-core:build:ios`, `pnpm prebuild:ios:dev`, then `pnpm ios:dev`. You need an Apple developer team that can sign the app's App Group, keychain group and App Attest entitlements.

Every id of the build comes from the overlay's `app-identity.json` (step 0).

Push credentials are optional too. Both commands need the admin key:

- `pnpm push:apns --network <network> --namespace <namespace> --variant development` sets APNs, with `APNS_TEAM_ID`, `APNS_KEY_ID`, `APNS_BUNDLE_ID`, `APNS_ENVIRONMENT` and `APNS_P8_KEY` from your vault.
- `pnpm push:fcm --network <network> --namespace <namespace> --firebase-project <id>` sets FCM for the Google Play build, with `FCM_SERVICE_ACCOUNT_JSON` from your vault.

## 11. Check the namespace against the repository

List the keys you own for your namespace in the overlay's `namespace-keys.json`, under its `<network>/<namespace>`: the admin key and the storage key. Each entry has the label the key was minted with, what it is for, and where its value lives, never the value. A key minted without a label is listed with `"label": ""` and its `"id"`. The guard cannot judge a namespace the file does not name (exit 2). Then run:

```bash
<vault> run -- pnpm deploy:guard --network <network> --namespace <namespace>
```

The guard only reads. It exits 0 when the namespace holds exactly what the repository says: every function, deployed as its `function.yaml` says and at the build made here (compared where the gateway names a hash of what it runs, and said as not compared where it names none), every trigger, the secrets by name, the WebRTC policy, and the keys (none unlisted, none missing, none expiring within 30 days). An optional secret you left unconfigured is not a finding. Exit 1 lists each difference, and exit 2 means the guard could not judge: a wrong target, or a read that failed.

## Other operator scripts

These are generic and need `--network <network> --namespace <namespace>` (or `--deployment <name>`) and the admin key: `pnpm attest:policy` (attestation mode), `pnpm trial` (free trials), `pnpm gift` (gift codes), `pnpm notice` (notices to accounts), `pnpm reserved-names`, `pnpm suspend`, `pnpm takedown` and `pnpm reports`. Each script's header in `scripts/` says what it does.
