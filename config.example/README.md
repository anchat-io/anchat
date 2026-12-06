# config.example — the shape of a config overlay

Copy this directory to `config.local/` (or anywhere, and point `ANCHAT_CONFIG_DIR` at it), then
replace every value with your deployment's. Every value here is fake but well formed, so a copy
passes `pnpm config:check` until you replace them. The app's env files (`.env.dev`, `.env.prod`)
are not here: `pnpm env:pull` writes them from your source. The overlay is never
committed (`.gitignore`); `scripts/deployment-config.cjs` reads it, and
[docs/run-your-own.md](../docs/run-your-own.md) says how each file is made.

| File | What it holds |
|---|---|
| `app-identity.json` | Your app id (reverse-DNS; development is `<id>.dev`), App Store id, group-link host, Apple team and each variant's Firebase project, `null` where you have none. |
| `networks.json` | Your Orama networks (name → host) and the one each app variant talks to. The app bundles it. |
| `deployments.json` | Named targets for the operator scripts (`--deployment <name>`): CLI network, network, namespace, variant, secrets source, Firebase project; and `releases`, the deployment each variant's release builds serve. |
| `.env.dev`, `.env.prod` | (not here) The app's gateway, namespace and ntfy host per variant; written by `pnpm env:pull`, never by hand. |
| `keys/directoryKeys.json` | The directory key's public half per `<network>/<namespace>`; written by `pnpm directory-keys`. |
| `keys/introKeys.json` | The intro, lookup and link token roots; written by `pnpm token-keys --family intro`. |
| `keys/glogKeys.json` | The group log's write and read token roots; written by `pnpm token-keys --family glog`. |
| `keys/glogReceiptKeys.json` | The group log's receipt key(s); written by `pnpm glog-receipt-key`. |
| `keys/tierKeys.json` | The tier certificate key; written by `pnpm tier-keys`. |
| `keys/reportKeys.json` | The report key's public halves; written by `pnpm report-keys`. |
| `namespace-keys.json` | The namespace keys you own, per `<network>/<namespace>`, by label, with their purpose and where their value lives (never the value); the deploy guard holds the namespace to it. |
| `development-only.json` | `{ "namespace": "<network>/<namespace>" }`: your development namespace, the one place the development-only functions may exist, or `null` for none. |
| `attestation-policy.json` | Your device attestation policy per variant: Apple team id, bundle id, Android package and signing certificate digests. |
| `release-signing.json` | The production APK key's and Play upload key's SHA-256 (release builds only). |
| `releases/builds.json` | The production builds released, per channel (release builds only; `pnpm release:check` writes it). |
| `google-services.dev.json`, `google-services.prod.json` | (not here) Your Firebase project's config, needed by a Google Play build only. |
| `forbidden-literals.json` | Optional. `{ "literals": [{ "value", "what" }] }`: values of your deployment that your own tree must never contain (ids, digests); the deployment-literals test fails on any of them, in any case, and skips the check when the file is absent. |
