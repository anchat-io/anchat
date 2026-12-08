# Contributing to AnChat

## Before your first contribution: the CLA

We ask every contributor to sign the [AnChat Contributor Licence Agreement](legal/CLA.md) (or, for
a company, the [Entity CLA](legal/CLA-ENTITY.md)). The CLA assistant asks you on your first pull
request; it takes a minute.

What it means, in short:

- You keep the copyright in your work; you give us a licence to use and relicense it.
- We promise that what you contribute to the AGPL parts stays available under the AGPL. What
  you contribute to the server is published under the Business Source License with the rest
  of its version, and becomes AGPL with that version on its Change Date, four years after it
  is published.
- The licence to relicense lets us ship AnChat on the app stores and keep the server under the
  Business Source License.
- The AGPL parts are published with the [additional permissions](LICENSE-EXCEPTION.md) that
  allow app-store distribution; they apply to your contributions to those parts too.

By submitting a contribution you also confirm that you wrote it, or have the right to submit
it, and that you have reviewed anything a tool helped you write.

## Bugs, security issues and larger changes

- **A bug:** open an issue with the bug form. We fix what we can reproduce, so give the
  version and build, where you installed it, your phone and system version, and numbered
  steps. Never put a recovery phrase, a key, a gift code or anyone's messages in an issue.
- **A security issue:** never in a public issue; write to `security@anchat.io`
  ([SECURITY.md](SECURITY.md)).
- **A larger change** (a feature, a new dependency, anything in the crypto, the protocol or
  the server): open an issue first and wait for an answer before writing code, so your time
  is not spent on something we cannot take.

## How a pull request lands

This repository receives our `main` and the release tags; the work between releases happens
in a private copy. An accepted pull request is therefore not merged here: we bring it into
that copy, review and test it there, and commit it as a signed commit of ours with you as
`Co-authored-by`. It ships in the next release, and the pull request is closed with a link
to that release.

## Licence headers

[REUSE.toml](REUSE.toml) covers every path of the repository: it says which licence each
file is under (AGPL-3.0-only for the app, BUSL-1.1 for the server and the scripts that
deploy it). A new file needs no header; a new path that belongs to the server or its
deploy scripts goes in REUSE.toml's BUSL-1.1 list in the same change.

## Getting set up

1. Install Node at the version in [.nvmrc](.nvmrc) and pnpm at the version `packageManager` in
   [package.json](package.json) names (Corepack picks it up).
2. Install Rust (the crypto core, `native/crypto-core`), and Xcode or the Android SDK.
3. If you'll touch serverless functions: Go, [TinyGo](https://tinygo.org/getting-started/install/)
   and the Orama CLI at the release your network runs; [docs/run-your-own.md](docs/run-your-own.md)
   lists the versions.
4. Clone, then
   `pnpm install && (cd tests && pnpm install)`.
5. Read the architecture rules below. They're load-bearing — start there.

## Pull requests

- Branch from `main`.
- One purpose per pull request.
- CI must pass ([.github/workflows/ci.yml](.github/workflows/ci.yml)): a pull request runs the
  static checks, the Rust core's tests and the serverless checks; the Jest shards, the channel
  check and the licence check run on our `main` once we bring your change in. `pnpm verify`
  runs all of it locally.
- CI reads one repository variable: `CI_RUNNER` (the runner label every job runs on; unset, it is
  `ubuntu-latest`).
- No pre-commit hook runs today: format the files you changed (`npx prettier --write <files>`)
  and run `pnpm lint` yourself.

## Code style

- TypeScript strict mode is on.
- Path aliases: import via `@/...`. Don't use deep relative paths (`../../../`).
- Prettier formatting: run `npx prettier --write` on the files you changed before pushing.
- Don't add comments that just describe what code does; reserve comments for non-obvious *why*.
- Don't introduce new `any` casts — fix the type or `@ts-expect-error` with a reason.
- Don't use `console.*` in new code — `import { logger } from "@/infrastructure/logger"`.

## Architecture rules — read first

The local-first architecture has hard rules about which layers may touch I/O, what's allowed in render paths, and where each kind of work lives:

- Render-path code reads from the local database through the hooks in `src/presentation/hooks`. Nothing in the render path touches the network.
- A user action is a use case (`src/core/use-cases`) that takes `Deps` and runs one local SQL transaction plus one outbox row. The outbox sends it later, with the same request key every time.
- Inside a transaction the only way to the database is its `tx`; a network call is made outside any transaction.
- The server owns the writes of what it stores (public groups, accounts, devices): its functions order them, and clients are woken and pull the deltas. Direct and private-group messages are sealed deposits into the recipient devices' mailboxes.
- A rule every writer of a row must keep lives in one shared function, not in each writer.

ESLint ([eslint.config.mjs](eslint.config.mjs)) and the static specs under `tests/specs` hold many of these rules; a refusal names the rule. Your own namespace (the config overlay, secrets, deploys, server migrations) is [docs/run-your-own.md](docs/run-your-own.md).

## Where each kind of change lives

| Kind of change | Folder |
|---|---|
| New screen / feature | `src/features/<name>/` |
| Cross-feature presentational component | `src/ui/<name>/` |
| Reactive read for the UI | `src/presentation/hooks/use<Entity>Query.ts` |
| Pure user-action logic | `src/core/use-cases/<entity>/<verb>.ts` |
| Persistent state read/write API | `src/data/repositories/<Entity>Repository.ts` (DI'd via CompositionRoot) |
| Pure types (no I/O, no React) | `src/domain/<entity>/` |
| I/O orchestration / sync / outbox / RPC | `src/infrastructure/` |
| Apply handler for sync events | `src/infrastructure/sync/applyHandlers/<entity>.ts` (also register in `index.ts`) |
| Live (ephemeral) signaling — WebRTC | Use `getLocalFirstInfra().signaling` |
| New SQL table or column | New migration in [db/migrations/](db/migrations/) (`pnpm db:codegen` after if local-targeted) |
| Server-side action handler | `serverless/<entity>-<verb>/` |

## Database migrations

```bash
# After adding NNNN_<name>.sql to db/migrations/:
pnpm db:codegen              # if @target includes "local"
pnpm db:build:server         # stage + tinygo-build the migrate WASM
pnpm db:deploy --deployment <name>     # upload (or --network <network> --namespace <namespace>)
pnpm db:migrate --deployment <name>    # apply on RQLite
pnpm db:status --deployment <name>     # confirm
# Restart the app — local migrations apply on every boot
```

Authoring rules in [db/migrations/README.md](db/migrations/README.md). Forward-only: never edit a migration that's been applied; append a new one.

## Tests

`pnpm verify` runs every check CI blocks on: type-check, schema and codegen drift, the Rust crypto core's tests, the Jest suite (about 19,000 tests), the server functions' SQL, `go vet`, ESLint and the channel check. The whole run takes about 25 minutes; while you work, run the part you touch (`pnpm test -- <pattern>`).

Then smoke-test against your development namespace (docs/run-your-own.md):

1. `pnpm prebuild:ios:dev` (or `prebuild:android:dev:direct` / `:play`) — only when native config or modules change
2. `pnpm ios:dev` / `pnpm android:direct` / `pnpm android:play`
3. Sign in → send message → 1:1 call → settings → relevant flow for your change

If you're touching backend serverless code: `orama function invoke <name> --data '{...}'` and `orama function logs <name> --limit 50`.

## Commits

We follow Git's own conventions:

- **Subject:** `area: Summary`, at most 72 characters (aim for 50), capitalised, no full stop,
  in the imperative ("Fix", "Send", "Drop"; not "Fixed" or "Fixes"). The area is the part that
  changes, in lower case: `android`, `ios`, `desktop`, `server`, `crypto`, `db`, `groups`,
  `calls`, `wallet`, `auth`, `docs`, `ci`, `deps`, `release`.
- **Body:** after one blank line, what changes and why, wrapped at 72 characters. The diff
  already shows how. A small, obvious change needs no body.
- One logical change per commit.
- When your pull request lands, we write the final commit in this style and credit you as
  `Co-authored-by`.

For example:

```
wallet: Show a spinner while the network fee is worked out

The price button stayed grey with no sign of progress while the
network fee was estimated, so it looked as if nothing happened.
```

## Asking questions

- Conventions and folder layout: this file and the [README](README.md)
- Your own namespace, deploys, migrations: [docs/run-your-own.md](docs/run-your-own.md)
- Schema authoring: [db/migrations/README.md](db/migrations/README.md)

When in doubt, match an existing entity. `messages`, `conversations`, `calls` have full implementations end-to-end (migration → repo → use case → apply handler → presentation hook → server function).
