# AnChat

AnChat™ is a local-first, post-quantum, end-to-end encrypted messenger for iOS and Android. An
account is a recovery phrase generated on the phone, not a phone number or an email address, and
the same phrase derives the account's self-custodial wallet. Every screen renders from an
encrypted database on the phone. In the background the phone talks to the
[Orama Network](https://orama.network), a peer-to-peer network of nodes that runs AnChat's server
side: single-purpose Go functions compiled to WebAssembly, over a database replicated across the
nodes (rqlite, Raft). Those functions store ciphertext, order events and wake devices. No key that
opens a message exists on any node.

AnChat is funded by subscriptions. It carries no advertising and no analytics SDK.

No independent security audit has been published yet.

The whitepaper is in [docs/WHITEPAPER.md](docs/WHITEPAPER.md).

---

## What it protects

| | Direct message | Private group | Public group |
|---|---|---|---|
| Who can read it | you and the other person | members, each from their invitation on | members, including everything said before they joined |
| Post-quantum key exchange | yes | yes (group keys travel over post-quantum sessions) | yes (the archive key travels over post-quantum sessions) |
| Forward secrecy | yes, and post-compromise security | yes, healing when the sender key rotates | no, by design: the history stays readable |
| Who sent it, seen by the server | no (Sealed Sender) | no (Sealed Sender) | yes |
| Member list on the server | none | none | yes |

- **Key agreement and ratchet.** A PQXDH handshake (X25519 and ML-KEM-768, combined with
  HKDF-SHA-256), then the Triple Ratchet: a double ratchet with encrypted headers plus a sparse
  post-quantum ratchet. A session key holds as long as either X25519 or ML-KEM-768 holds.
- **Sealed Sender.** Direct and private-group messages are sealed deposits (encrypted envelopes)
  into the recipient device's mailbox, through a door (an address the recipient issued and can
  close), on a socket that carries no account. The sender's certificate is inside the seal.
- **Devices.** Each device has its own keys. The account signs a roster of its devices, and a
  message is sealed to the devices a verified roster lists, never to keys the server hands out
  on its own say. A new phone joins only when an existing device approves it, or through
  recovery with the optional 6 recovery words and the recovery phrase, after a 24-hour wait.
  Safety numbers let two people check each other's keys.
- **Groups.** A private group's messages are sealed deposits to each member's devices; its
  changes (members, roles, settings) are kept in a sealed log the server cannot read. A new
  member gets nothing from before the invitation that brought them in. A public group's history
  is readable by every member, past and present.
- **Files** are encrypted on the phone with a fresh key per file, carried inside the message.
- **Calls.** 1:1 calls and group calls of up to four are end to end between each pair of devices
  and relayed, so participants do not learn each other's IP address. **Spaces**, live audio and
  video rooms in a public group, go through a media server and are **not** end to end.
- **On the phone.** The database is encrypted (SQLCipher), and message history is sealed again
  under a key readable only while the phone is unlocked, and dropped from memory when you leave
  AnChat.
- **Push** wakes carry no message text, no sender and no conversation id.

Every messaging primitive runs in one Rust core, [native/crypto-core](native/crypto-core), the
same code on iOS, on Android and in the test suite. AnChat introduces no new primitive.

**What it does not protect.** The server knows accounts only by random ids: it stores no name,
username, photo or bio in readable form. Profiles are encrypted on the phone, and a username is
kept only as a one-way tag (it reaches the server once, when it is set, to make that tag, and is
not stored). So where this list says the server sees who, it means random account ids, never
names. It sees which mailbox receives a deposit and when, padded sizes, each account's devices,
subscription tier and wallet address, that one account id holds a door to another, which account
ids are in a Space, and the IP address of each connection. A public group's name, description
and picture are public. Apple, and Google
for the Google Play build, see when a phone is woken and the type of wake. There is no cover
traffic. Public groups keep their membership and senders on the server. An unlocked or
compromised phone exposes what that phone can read. Lose every device without the optional
6 recovery words and the account is gone; the recovery phrase still recovers the wallet.

[SECURITY.md](SECURITY.md) has the full list, with the code path of every claim.
[docs/proverif/](docs/proverif/) holds seven symbolic models of the protocol and says what they
show and what they do not.

---

## Install and verify

AnChat is published on the [App Store](https://apps.apple.com/app/id6813949863), on
[Google Play](https://play.google.com/store/apps/details?id=io.anchat), and as a signed APK for
Android phones without Google services, such as GrapheneOS, attached to every
[release](https://github.com/anchat-io/anchat/releases/latest).

Every release publishes the SHA-256 of its builds, signed with the release key. To check a
download, and to check that its JavaScript and its Rust core are this source, follow
[docs/VERIFY_BUILD.md](docs/VERIFY_BUILD.md). It also says which parts of each build are not yet
reproducible.

---

## Beta

Want new versions first and to help with testing? Join the beta on
[TestFlight](https://testflight.apple.com/join/eeZwPYdr) or
[Google Play](https://play.google.com/apps/testing/io.anchat). Beta builds can have bugs; for a
calm life, stay on the store version.

## Build

You need Node (the version in [.nvmrc](.nvmrc)), pnpm, Rust, and Xcode or the Android SDK.
[docs/run-your-own.md](docs/run-your-own.md) lists the versions. Everything installs from the
public npm registry.

```bash
pnpm install && (cd tests && pnpm install)
cp -R config.example config.local   # fake but well formed: replace every value
pnpm config:check
```

The repository names no deployment. The app id, the network it talks to and the pinned public
keys live in a config overlay (`config.local/`, or the directory `ANCHAT_CONFIG_DIR` names);
[config.example/](config.example/) shows its shape.

Expo Go will not work, because the app has its own native modules. Builds are made on your own
machine:

```bash
pnpm prebuild:ios:dev                # after a native change
pnpm ios:dev

pnpm prebuild:android:dev:direct     # the APK; prebuild:android:dev:play for Google Play
pnpm android:direct                  # or android:play

pnpm start                           # Metro only, for an installed development build
```

Release builds are `pnpm release:ios` and `pnpm release:android:play|direct`
([scripts/release-build.mjs](scripts/release-build.mjs)).

```bash
pnpm verify      # every check: types, schema, the Rust core, Jest, the server functions, lint
```

## Run your own

To run AnChat against a network namespace of your own, follow
[docs/run-your-own.md](docs/run-your-own.md): you generate the server's secrets, migrate the
database, deploy the functions, pin the public keys and write the app's env file. You need none
of ours. The server's licence (below) allows this for non-production use.

---

## Repository layout

```
src/                     the app (Expo Router routes, features, use cases, data, sync, calls)
native/crypto-core/      the Rust crypto core
modules/, modules-play/  native modules (modules-play: the Google Play build only)
plugins/                 Expo config plugins
db/migrations/           the schema, for the server and the phone
serverless/              the server functions (Go, built to WebAssembly, run on the Orama Network)
scripts/                 build, release, deploy and operator scripts
tests/                   the Jest suite, vectors and fixtures
docs/                    verifying a build, running your own, the ProVerif models
config.example/          the shape of a config overlay, with fake values
```

---

## Support

Questions and help: the [documentation](https://anchat.io/docs) or `support@anchat.io`. Issues
on GitHub are for bugs.

## Report a bug

Open an issue with the [bug form](https://github.com/anchat-io/anchat/issues/new/choose). Never
include a recovery phrase, keys or anyone's messages. A security issue goes to
`security@anchat.io` instead.

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md). Contributions need the [CLA](legal/CLA.md).

## Security

Report a vulnerability privately to `security@anchat.io`, not in a public issue.
[SECURITY.md](SECURITY.md) says what to include and what to expect.

---

## Cryptography notice

This software includes cryptography. The country you live in may restrict the import,
possession, use or re-export of encryption software. Before using it, check your country's
laws. The source code is published in full in this repository.

## Licence

AnChat is open source where your privacy depends on it.

- **The app, its native modules and its encryption core** are free software under the
  [GNU Affero General Public License v3.0 only](LICENSE). You can read, build, audit, change
  and share them. [Additional permissions](LICENSE-EXCEPTION.md) (AGPL section 7) let anyone
  link them with the platform libraries of the mobile operating systems and distribute them
  through app stores, as long as the source of each version stays available.
- **The server** (`serverless/`, the server database schema and migrations, and the server
  scripts named in [REUSE.toml](REUSE.toml)) is source-available under the
  [Business Source License 1.1](serverless/LICENSE): you may read, build, test and audit it,
  but not run it in production. Each server version becomes AGPL-3.0 four years after it is
  published. The server never sees your messages: they are encrypted on your device by the
  open-source app before they leave it.
- **Documentation** is [CC BY-SA 4.0](LICENSES/CC-BY-SA-4.0.txt); **test vectors** are
  [CC0 1.0](LICENSES/CC0-1.0.txt), except the server SQL vectors (BUSL-1.1) and one third-party file,
  as [REUSE.toml](REUSE.toml) lists.
- **The name "AnChat" and its logos are not licensed.** Forks are welcome under their own name
  and icon: see [legal/TRADEMARKS.md](legal/TRADEMARKS.md).

Copyright (C) 2026 ICXCNIKA OÜ. AnChat is a trademark of ICXCNIKA OÜ. See [NOTICE](NOTICE) and
[legal/TRADEMARKS.md](legal/TRADEMARKS.md).
