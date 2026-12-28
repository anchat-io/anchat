# Security

> **Status: version 1.0. No independent security audit has been published.**
> This document states, in brief, what AnChat protects, what it does not, and what the
> operator of the network can observe. The full design is the protocol specification (to be
> published). Every claim here should be checkable in the code at the paths named. If one is
> wrong, that is a bug: report it (below).

---

## 1. What is protected

### Identity and devices

- An account is a BIP-39 recovery phrase. No phone number and no email address are asked for.
  To the server, an account is a random account id. It stores no name, username, photo or bio in
  readable form.
  The account identity key (`I_acct`, Ed25519) is derived from the seed
  (`src/data/crypto/v2/accountIdentity.ts`).
- Every device has its own identity and keys. The account signs a **device roster**, a chain of
  signed versions (`src/data/crypto/v2/roster.ts`, `rosterChain.ts`): messages are encrypted to
  the devices a verified roster lists, never to keys the server hands out on its own say.
- The recovery phrase alone is not a device. A new device signs in pending, and joins only when
  an existing device approves it, or through the recovery flow.
- **Safety numbers** let two people check, in person or over another channel, that they hold each
  other's real account keys (`src/data/crypto/v2/safetyNumber.ts`). A changed key
  is shown, not hidden.

### Messages

Every messaging primitive runs in one Rust crypto core, `native/crypto-core`, the same code on
the phone and in the test suite. No JavaScript crypto library is used for them
(`tests/specs/no-js-crypto-libs-static.test.ts`). The in-app wallet uses its own chain libraries
(JavaScript) for transaction signing; their randomness comes from the core
(`src/data/crypto/core/globalCrypto.ts`).

| Role | Primitive |
|---|---|
| Key agreement | PQXDH-style handshake: X25519 and ML-KEM-768 (FIPS 203), combined with HKDF-SHA-256 (`src/data/crypto/v2/pqxdh.ts`) |
| Direct messages | the Triple Ratchet (cipher suite 2, every new pairwise session): the double ratchet, with encrypted headers, plus a sparse post-quantum ratchet that sends an ML-KEM-768 exchange in pieces across messages and mixes it into the root once per epoch (`cipherSuite.ts`, `ratchetSessionS2.ts`, `pqBraid.ts`) |
| Delivery (Sealed Sender) | a sealed deposit (X25519 + ML-KEM-768 seal, sender certificate signed by the sending device, inside the seal) into the recipient device's mailbox, through a door the recipient issued, on a socket that carries no account (`deposit.ts`, `senderCert.ts`); a first contact spends a one-time blind intro token (RFC 9497 POPRF) |
| Padding | inside the seal (`padding.ts`): chat messages to a Padmé length with a 1 KiB floor, key and membership messages to one fixed size per cipher suite, files to a Padmé length inside their stream (`stream.rs`); a deposit is a whole number of 8 KiB classes |
| Groups | sender keys per member device, distributed over the pairwise sessions to the members of a signed membership chain, rotated on every membership change, and once it is 7 days old or has sealed 1,000 messages (`senderKey*.ts`); a private group is a group log the server keeps, written with pseudonymous tokens: the server cannot read an entry's sealed half or tell who wrote it (`glog*.ts`) |
| Message and header encryption | XSalsa20-Poly1305 |
| Files (attachments, media) | STREAM over XChaCha20-Poly1305, one key per file (`native/crypto-core/src/stream.rs`) |
| Signatures | Ed25519 (strict verification); hardware device keys are P-256 (verified only) |

The post-quantum leg is hybrid: recovering a session key needs X25519 **and** ML-KEM-768 to be
broken. The ratchet gives forward secrecy and post-compromise security between devices that keep
talking; healing is not claimed against an attacker who keeps using a stolen live session state.
Private groups heal only when the sender key rotates. AnChat introduces no new primitive; every
one is a published construction. Seven symbolic models of the protocol are checked with ProVerif
([docs/proverif/](docs/proverif/)); a symbolic model treats the primitives as perfect and does not
check the code.

**Private groups** give a new member nothing from before the invitation that brought them in:
they are never sent those messages or a key that opens them, and their device drops any that
arrive late. The floor is the position of the invitation in the group's own sealed log, kept on
the members' devices (`src/infrastructure/grouplog/GroupLogApplier.ts`,
`src/infrastructure/delivery/groupEventApplier.ts`); the server holds no private group and no
floor. A member who already read a message can still pass its content on.

**Public groups** are different on purpose: a new member can read the group's history, so their
messages are sealed under archive keys that past members keep. Treat a public
group as readable by anyone who was ever a member. Its membership chain signs every member's
role, and every member judges each change against the roles before it
(`judgePublicGroupChange` in `src/data/crypto/v2/publicGroupRules.ts`, mirrored by the gateway in
`serverless/oramahost/groupstateguard.go`): only the owner or an admin admits or removes, only the
owner removes an admin or moves a role, and the owner changes only by its own hand-over or a
proven vanish. A plain member and a hostile server together cannot add, remove or take over.

### Calls

- **1:1 calls and group calls (up to 4 people)** are end to end with DTLS-SRTP between each pair
  of devices, relayed through TURN only (`iceTransportPolicy: "relay"`), so participants do not
  learn each other's IP address. The call signaling, the DTLS fingerprints included, rides
  sessions set up with the post-quantum handshake (X25519 and ML-KEM-768) and is sealed to
  rostered devices, so swapping a fingerprint to sit in the middle would need breaking both. The
  media keys themselves come from DTLS and are classical: recorded call media is not protected
  against a future quantum computer.
- **Spaces** (live audio and video rooms in a public group) are **not end to end**: media is encrypted to
  the SFU, which decrypts and forwards it. The server runs a Space: it knows who hosts it, who
  holds a seat and who is muted. Control frames between participants are sealed to the seated members.

### On the phone

- The local database is encrypted (SQLCipher) under a key from the device's keychain/keystore.
- Settings, lists and the account's ids are kept in a second encrypted store (SQLCipher)
  under its own key in the device's keychain/keystore, not in plain files. Notification and
  call records that the native code writes are sealed the same way.
- Message bodies, attachment keys and media are additionally sealed under a history key that is
  readable only while the phone is unlocked (`src/data/crypto/v2/historyVault.ts`). AnChat also
  drops it from memory when the screen turns off or you leave the app, once the time the system
  gives to finish sending is over.
- On iOS the database is excluded from iCloud and computer backups
  (`NSURLIsExcludedFromBackupKey` on the app's Documents directory). On Android the app sets
  `allowBackup="false"`. A copy of the database is unreadable without the key the phone's
  keychain/keystore holds.
- Optional App Lock (PIN, bound to a hardware key), with an optional duress PIN and auto-erase
  after failed attempts, and screenshot blocking. Text fields ask the keyboard not to learn,
  suggest or autofill what you type (`src/ui/PrivateTextInput`); the keyboard decides whether to
  honour that.
- AnChat adds no analytics, crash-reporting, advertising or tracking SDK. The Google Play build
  links Google's push library (Firebase Cloud Messaging) and Play libraries; the direct APK
  holds no Google code. Check the dependency manifest ([package.json](package.json)) or a build.
- Store builds carry no development code: the development screens are left out of the
  bundle, and a scan of each built app refuses one that holds them.

---

## 2. What is not protected

- **What the server knows about an account.** The server knows an account by a random id, never
  by a name. A username is kept only as a one-way tag: it reaches the server once, when it is
  set, to make that tag, and is not stored. The server also holds, among other things, the
  account's devices and their platform, its wallet and other receive addresses, its subscription
  tier and its settings. For public groups it holds the members, who sent each
  message and when, and reactions, read positions and pins.
- **Metadata is reduced, not hidden.** Direct and private-group messages are deposited into the
  recipient device's mailbox through a door the recipient issued, with the sender's certificate
  inside the seal (Sealed Sender): the server does not learn who sent a message, and for a private
  group it holds no member list. It still sees which mailbox receives, when, padded sizes, which
  of the recipient's doors was used (a door is given to one contact, so that contact's deposits
  can be linked to each other, without a name), whether a deposit asks for a push or is a call
  ring, and the IP address of each connecting device. Of a private group's log it sees the kind
  of each change and the size of the pseudonymous token set. There is no cover traffic: an
  observer of both ends can correlate timing.
- **Public groups:** membership and the group's profile are known to the server.
- **Push** goes through Apple (APNs, PushKit), Google (FCM, for the Google Play build) or the
  Orama Network's ntfy push server (the direct APK). A wake carries no message text, no sender and no conversation
  id; the phone composes the notification itself (`serverless/oramahost/pushwake.go`). The push
  provider still learns that a device was woken, when, and the kind of wake.
- **A compromised unlocked phone** exposes what that phone can read. A device removed from the
  roster stops receiving new messages; it keeps what it already held.
- **Call media** is not post-quantum, and Spaces are not end to end (above).
- **No independent audit** has been published. Treat the claims above as our own, testable
  assertions.

---

## 3. Reporting a vulnerability

Report security issues privately. Do not open a public issue for a vulnerability.

**Contact:** `security@anchat.io`

Include the affected version, the component, how to reproduce it, and what an attacker gains. A
proof of concept helps.

What to expect:

- Acknowledgement within 72 hours.
- An assessment with a severity and a remediation plan.
- Credit in the release notes if you want it, and disclosure timing agreed with you.

**In scope:** the app, its native modules and crypto core, the server functions in `serverless/`,
the protocol, and the accuracy of this document.

**Out of scope:** the limits listed in §2, unless you show one is worse than described. Do not
test against accounts you do not control, and do not run denial-of-service tests against the
network.

---

## 4. Supported versions

Only the current release receives security fixes.

| Version | Supported |
|---|---|
| 1.0.x | Yes |
| older | No |
