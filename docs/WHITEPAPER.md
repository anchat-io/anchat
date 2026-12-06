# AnChat — Whitepaper

*This file is a copy of the whitepaper published on the website at <https://anchat.io/whitepaper>; the website version is the reference.*

A local-first, post-quantum encrypted messenger with a self-custodial identity

- **Version:** 1.0
- **Covers:** AnChat 1.0.0 and its end-to-end protocol
- **Published:** November 2026
- **By:** AnChat

## Abstract

Every mainstream messenger is funded by something its users cannot see. Advertising networks need the social graph. "Free" tiers need engagement. Cloud backups need plaintext. Even messengers with genuine end-to-end encryption still require a phone number, still run on servers a single company controls, and still hold the metadata that describes a life more precisely than its contents ever could.

AnChat is an attempt to remove those dependencies rather than promise restraint around them. It has no user accounts in the conventional sense — identity comes from a recovery phrase generated on the device, which is simultaneously a self-custodial multi-chain wallet. It has no application server — the device's own SQLite database is the source of truth for every screen, and synchronization happens in the background against serverless functions running on the decentralized Orama Network. And it is funded by subscriptions, paid through the app stores or, in the direct Android build, in crypto from inside the app, which is the only revenue model that does not create a structural reason to read anyone's messages.

Cryptographically, every direct message, group key, attachment key and call-signaling payload is protected by a hybrid post-quantum construction: an X25519 elliptic-curve exchange and an ML-KEM-768 (NIST FIPS 203) key encapsulation, combined under HKDF, inside a forward-secret ratchet with a separate session for every device. An adversary must break both to recover anything — which matters today, because encrypted traffic captured now can be stored until a cryptographically relevant quantum computer exists. Direct and private-group messages are sealed deposits made through doors that the recipient issued, so the network holds no record of who sent them to whom. Public groups work differently: there the network sees which account id posted, a random id and never a name. A push never carries an account id, a call leaves no call history on the network, only short-lived anonymous rows that name no one, and a file is stored under a random identifier with no name or content hash. Private groups run on a sealed group log. Seven models of the protocol were checked with the ProVerif tool; section 9.9 says what that does and does not show.

This document describes what the system does, how it is built, what it costs, and, in a dedicated section, what it does not protect against, or does not protect against yet. The last part is the one most whitepapers omit.

## Contents

- [1. Introduction](#1-introduction)
- [2. Threat Model](#2-threat-model)
- [3. Identity](#3-identity)
- [4. Architecture](#4-architecture)
- [5. Cryptography](#5-cryptography)
- [6. Privacy Features](#6-privacy-features)
- [7. The Wallet](#7-the-wallet)
- [8. Economics](#8-economics)
- [9. What We Do Not Claim](#9-what-we-do-not-claim)
- [A. Cryptographic Parameters](#appendix-a--cryptographic-parameters)
- [B. Glossary & References](#appendix-b--glossary)
- [C. Formal models](#appendix-c--formal-models)

## 1. Introduction

### 1.1 The problem is the business model, not the encryption

The public conversation about messaging privacy has largely been won on one narrow front: end-to-end encryption is now table stakes, and several large platforms have deployed it credibly. The conversation has not moved on to the harder question, which is what the platform still needs from you in order to exist.

A messenger funded by advertising needs to know who you talk to. A messenger funded by a parent company's other products needs your contact list to improve them. A messenger funded by venture capital needs growth metrics, which means engagement telemetry. None of these require reading message bodies — and that is exactly why message-body encryption has been so widely and comfortably adopted. It was never the part that generated revenue.

What generates revenue is everything around the message: who, when, how often, from where, with whom else, on which device, for how long. This is metadata, and it is strictly more legible than content. Content requires interpretation. A social graph with timestamps does not.

AnChat's position is that a privacy claim is only as strong as the revenue model underneath it. If a company must monetize its users to survive, it will eventually find a way to, whatever its founding intentions were. So AnChat is funded by subscriptions: users who want more than the free tier pay for it, and that is the entire model. There is no advertising surface, no data licensing, no analytics product, and nothing in the system's economics that improves when the operator learns more about anyone.

### 1.2 Phone numbers are identity leakage

Requiring a phone number to register converts a pseudonymous account into a government-linked one in most jurisdictions. It also builds an involuntary social graph: the moment a user grants contact access, the platform learns the connections between people who never agreed to be connected in its database.

AnChat requires no phone number, no email address, and no identity verification. An account comes from a recovery phrase generated locally in a few seconds. The username is a label chosen by the user and can be rotated; the underlying identity is the key.

### 1.3 The quantum deadline is a deadline for messages sent today

Elliptic-curve cryptography — the basis of essentially all deployed messaging security, including X25519 — is broken by Shor's algorithm on a sufficiently large quantum computer. No such machine is known to exist. This is frequently, and incorrectly, treated as a future problem.

It is a present problem because of *harvest-now, decrypt-later*: an adversary with storage and patience can record encrypted traffic today and decrypt it when the capability arrives. Any message whose confidentiality must outlast the next fifteen to twenty years is, in effect, already exposed if it is protected by classical cryptography alone.

AnChat therefore encrypts with a hybrid scheme from the start: X25519 combined with ML-KEM-768, the lattice-based key encapsulation mechanism standardized by NIST as FIPS 203. The reason for hybridization rather than a straight replacement is conservative: ML-KEM is young, and a hybrid fails only if **both** halves fail.

### 1.4 Design goals

1. **The device is authoritative.** Every screen renders from local storage. The network is never in the read path — an app that must ask a server what to display is an app that tells a server what you are looking at.
2. **The operator learns as little as the design allows.** Where metadata is structurally necessary, it is named openly rather than hidden behind a marketing claim.
3. **No silent failure.** Cryptographic operations that cannot complete correctly raise errors rather than falling back to a weaker path. A plaintext fallback is a backdoor with better manners.
4. **Post-quantum from day one**, not as a migration project.
5. **Self-custody without a second app.** Identity and wallet come from the same recovery phrase, so there is no bridge, no connector, and no third-party wallet in the trust path.

## 2. Threat Model

A threat model is only useful if it says what is *not* covered. This one does.

### 2.1 Adversaries considered

| Adversary | Capability assumed |
| --- | --- |
| Passive network observer | Records all traffic between device and infrastructure, indefinitely. May possess a quantum computer at some future date. |
| Infrastructure operator | Runs one or more Orama nodes. Full read access to everything persisted server-side. |
| Legal compulsion | Can compel any operator to produce everything that operator holds. |
| Device thief | Has physical possession of an unlocked or locked phone. |
| Coercive adversary | Has physical possession of the device and of the user, and can demand unlock. |
| Malicious peer | A legitimate account acting in bad faith inside a conversation. |

### 2.2 In scope — what the design defends

- **Message, media and call-signaling confidentiality** against every adversary above, including one that stores traffic today and decrypts it after quantum computers arrive.
- **Content confidentiality against the infrastructure operator.** Operators hold ciphertext and public keys. There is no key-escrow path, no server-side plaintext index, and no "encrypted backup" whose key the operator can produce.
- **Content confidentiality under legal compulsion**, as a consequence: an operator cannot produce what it does not have.
- **At-rest confidentiality on a lost device**, via App Lock and OS-keychain storage of the account's keys.
- **Coerced-unlock resistance**, via a duress PIN that silently erases the account's data on the device behind an empty screen, with no warning.
- **Seizure of the recovery phrase.** The 12-word recovery phrase alone does not let a new phone read your messages: a new device needs approval from a device the account already trusts. With the optional 6 recovery words, an account with no device left can be recovered after a 24-hour wait that any of its listed devices can cancel. Past messages are not restored either way.
- **Identity theft via account recovery.** There is no recovery flow to socially engineer, because there is no server-side credential to reset.

### 2.3 Explicitly out of scope

- **A compromised endpoint.** Malware with code execution on the device defeats every property above. This is true of all messengers and is not solved by any of them.
- **Metadata at the infrastructure layer.** Direct chats and private groups leave no server-side membership and no sender on the wire (section 4.6), but the recipient device, bucketed delivery times and, for public groups and Spaces, membership (as random account ids, never names) are still visible to the infrastructure, and AnChat does not claim to hide timing and network address from an operator who watches both ends. See section 9.1 — this is the most important limitation in this document.
- **Traffic analysis by a global passive observer.** Message sizes are padded, but no cover traffic is sent. AnChat does not claim to defeat timing correlation.
- **The other participant.** Anyone you message can screenshot, forward, or keep it. Screenshot Block raises the cost on mobile; it does not eliminate a second camera pointed at the screen.
- **On-chain privacy.** A subscription paid in crypto from the direct APK (USDC, SOL or $ANCHAT) is an ordinary public blockchain transaction. This is deliberate, because it makes the payment verifiable, but it is not private. A subscription paid through the App Store or Google Play is not on a blockchain.
- **Group and call limits.** Private groups are post-quantum protected and have forward secrecy, but they heal after a device compromise only when the sender key rotates. Space media is not end-to-end encrypted. See sections 5.4, 5.5 and 5.8.

## 3. Identity

### 3.1 One recovery phrase, many devices

An AnChat account starts from a 12-word recovery phrase generated on the device. From it come the account's root identity and its **Solana**, **Ethereum**, **Base** and **Bitcoin** wallet keys; the account signs in with its Solana address, and the server knows the account by a random id. Messaging keys are not shared across phones: **every device generates its own keys** (an Ed25519 signing key, an X25519 key and an ML-KEM-768 key, with signed prekeys that rotate daily), and the account publishes a signed, versioned **device roster** that says which devices are current. A peer encrypts to each device on that roster.

Identity and wallet are not linked accounts; they are the same root secret. The secret derived from the recovery phrase is kept in the platform secure storage, iOS Keychain or Android Keystore, sealed under the history key of section 5.7, so it can be read only while the phone is unlocked. The app keeps no copy of the 12 words themselves: the built-in wallet keeps them, encrypted under the wallet password. What reaches the network is the set of **public** keys peers need in order to encrypt to the user. Each session is also bound to a key held by the phone's secure hardware.

The account can also set up **6 recovery words**, optionally, and only when the account is created; they can never be added later. They are separate from the 12-word phrase. If every device is lost, the 6 words, with the recovery phrase, let the account, its profile and its friends come back after a 24-hour wait that any listed device of the account can cancel; private groups return as their members let the new device in again. They do not bring back message history. Without the 6 words, an account that has lost every device cannot come back; the recovery phrase still recovers the wallet.

### 3.2 Registration

Registration consists of generating the recovery phrase, choosing an available username, and publishing the first device's public-key bundle. There is no email, no phone number, no captcha, and no approval step. An account acts only once its signup is finished, and a new account sends nothing until its device is registered, so no message is ever encrypted to keys that do not yet exist.

What the network learns at registration: a username, which reaches the server once, when it is set or changed, to make a one-way tag and is not stored (the readable name lives inside an encrypted profile), a set of public keys, and the wallet address that owns them. Nothing else is asked for and nothing else is stored. Phone contacts are never uploaded, and a person is found only by an exact username or invite code, within a rate budget.

### 3.2.1 Adding and removing devices

The recovery phrase alone does not make a device. A new phone that is given the recovery phrase becomes a *pending* device: it reaches only its own session and cannot read or send until it is admitted. Admission is by an existing device, after Face ID or PIN, matching a six-digit code, one request at a time. The six recovery words are optional and used only to recover an account after every device is lost; they are never needed to create or manage a group. An account with no device left can start a recovery with them; the recovery waits 24 hours, any device still on the roster can cancel it, and the owner is alerted; if the account's own removals have emptied the roster, there is nobody to cancel and the wait is skipped. An account holds at most five devices. A removal is signed by the account key; the removed phone verifies it when it next connects and erases itself, and the account's other devices then end its gateway session.

### 3.3 The cost of self-custody

Self-custody is symmetric: no operator can seize the account, and no operator can restore it. A user who loses every device without having set up the 6 recovery words has lost the account permanently; the recovery phrase still brings back the wallet and its funds. A user who also loses the recovery phrase loses the wallet as well. There is no reset link, because there is nothing on the server capable of authorizing one. This is stated plainly in the application at the moment the recovery phrase is shown, and it is stated plainly here. It is a real trade-off, not a footnote.

## 4. Architecture

### 4.1 Local-first

AnChat is not a thin client over a remote database. The device holds a full SQLite database that is the single source of truth for every rendered screen. A user action — sending a message, reacting, renaming a group — is written locally inside one transaction and returns immediately. Nothing in the interaction path waits on the network.

- **The app works offline.** Chats open, history scrolls, messages compose and queue.
- **The app is fast on a bad connection**, because latency was never in the render path.
- **The server does not learn what you are reading.** There is no per-screen query hitting a backend, so there is no server-side record of which conversation you opened and when.

### 4.2 Layers

```text
UI              renders only; no I/O, no SQL
 │              reads via reactive hooks, writes via use cases
DOMAIN          pure functions; one local transaction per action
 │
DATA / INFRA    repositories over local SQLite; sync engine; outbox
 │              sealed deposits through doors, no account on the socket;
 │              one authenticated WebSocket for the account and public groups
SERVERLESS      Go/WASM functions on the Orama Network
                store the deposit or the action → publish wake-up
```

Dependencies point inward only. No component in the render path may reach the network; the layer boundaries are checked in the code base's lint configuration rather than left to convention.

### 4.3 The write path

**Phase 1 — local, synchronous.** In a single transaction the client generates a message ID and timestamp, encrypts the body, inserts the message row as `PENDING`, inserts the sender's receipt, updates the conversation, and enqueues one row into an **outbox** table carrying the operation name and an idempotency key equal to the message ID. The transaction commits; the UI re-renders. No network call has occurred.

**Phase 2 — background, asynchronous.** An outbox flusher sends the queued operation. A direct message or a private-group message is sealed once for every recipient device and deposited through a door, on a socket that carries no account (section 4.6); each recipient device pulls its own mailbox and acknowledges it. Only a public-group action travels as an RPC over the authenticated WebSocket: a serverless function authenticates the caller, validates membership, assigns a monotonic sequence number, persists the ciphertext, appends to the group's event log, publishes a wake-up notification, and acknowledges. Once the network has acknowledged, the client marks the message `SENT`.

The outbox is what makes the system durable rather than merely optimistic. If the app is killed mid-send, the row survives; if the network fails, it retries with exponential backoff; if the server has already processed the operation, the idempotency key causes it to return the original result instead of duplicating the write. Writes are never issued outside this path.

### 4.4 The read path

A wake-up notification carries no message content. What it does carry depends on its type: a deposit wake carries the phone's own topic tag, a call ring carries a sealed ring and the server's time in seconds, and an account event carries the device's own tag and a position on its own feed, and no account id. A receiving device compares it to its own high-water mark and, if behind, requests the missing deltas, applies them idempotently into local SQLite, and advances its cursor. Because the fan-out channel transports no content, the pub/sub layer is not a place where message data can leak; and because application of deltas is keyed on stable IDs, replay is harmless.

### 4.5 The Orama Network

The server side is well over a hundred stateless Go functions compiled to WebAssembly, running on the [Orama Network](https://orama.network), a peer-to-peer infrastructure. Each function is single-purpose: create a message, rotate a group key, verify a payment, prune expired records.

Persistence is a distributed SQLite (rqlite) namespace replicated across nodes via Raft consensus. Attachments are stored as sealed files on the network and named by an opaque file id. There is no long-lived application process holding state between requests, and therefore no process to compromise and observe over time.

The distinction that matters is not decentralization as a slogan; it is what the infrastructure is *capable* of. Because the functions only ever handle ciphertext, public keys and the routing metadata described in section 9.1, adding nodes does not expose content, and compromising a node does not yield plaintext. The system's confidentiality does not rest on the honesty of whoever operates it — which is the only form of that claim worth making.

### 4.6 The delivery plane: sealed sender and mailboxes

The server is split into two planes. The **account plane** is authenticated and knows the account: rosters, prekeys, the encrypted profile, subscriptions, mailbox registration and attachment upload. The **delivery plane** carries everything that happens between people — messages, edits, reactions, receipts, key shares, group changes, call rings — and does not know the sender.

- **Mailboxes and doors.** Every device has mailboxes on the network. A recipient hands its contacts *doors*: short-lived capabilities issued by the recipient, each naming one account's mailboxes. A sender opens an anonymous socket with a door and may only deposit; the server learns which recipient the deposit is for and which door it came through, and nothing about who is depositing.
- **Sealed sender.** A deposit is sealed to the recipient device with a fresh key from a hybrid X25519 + ML-KEM-768 exchange; the sender's identity is inside the seal, with a short-lived certificate signed by the sending device key that the recipient checks after opening. The ratchet header, the kind of message and the conversation are inside the seal as well.
- **Blind intro tokens.** A first contact has no door yet, so it carries a one-time intro token obtained through a blind exchange (an RFC 9497 POPRF, with a per-month public input). The server can rate-limit introductions to an account without being able to link a token to the account that spent it. The issuer's one public key per purpose is pinned in the app, and the app verifies every answer against it.
- **One size class.** Every deposit is a whole number of 8,192-byte classes (at most eight). Short messages, receipts, reactions and decoys fit one class, so the size does not say what a deposit is. The sender adds independent per-recipient timing jitter.
- **No pair rows.** At rest the server holds accounts, devices, mailboxes, padded ciphertexts and times bucketed to the minute. It holds no participants table, conversation id, block, mute, pin, folder, receipt or call history keyed to a pair of people, so a full database dump does not contain the social graph. This holds even if the operator is malicious; it is a property of what is stored.
- **Push.** The wake for a deposit names nothing; the device pulls its mailbox and composes the notification itself (section 6.4).
- **Selective acknowledgement.** A device pulls its mailbox after a position and acknowledges a window of it, except for deposits it cannot judge *yet* (the sender's device list not verified, the session not landed, a group key not arrived). Those are held: the network keeps them under the mailbox's 30-day retention, the device keeps only their position, and it reads them back when the missing fact arrives. A held deposit never stops the page, and a flood from one sender costs the device one small row each.
- **Storage bounds.** The network bounds what a mailbox can be made to hold: a door's own budget, 30-day retention, at most 4,096 deposits per door, 4,096 for the intro and friend-QR doors together (so strangers never take room from contacts), and 100,000 per mailbox. Past a bound a deposit is refused with one name, `MAILBOX_FULL`.
- **Private groups.** A private group is an ordered, opaque log kept by the Orama Network. Members write with pseudonymous write tokens, the owner and admins hold the keys, and a joiner's floor is a position in the log. The network sees ciphertext, a position and the kind of each change, not who wrote an entry or who is a member. Public groups and Spaces keep server-side membership.

What this does not do is stated in section 9.1: the server still sees which recipient device a deposit is for and roughly when, and AnChat does not claim to hide the sender's network address from the node that serves the connection, nor to defeat an observer who watches both ends of the network at once.

## 5. Cryptography

### 5.1 Primitives

| Purpose | Algorithm |
| --- | --- |
| Classical key agreement | X25519 (Curve25519 ECDH) |
| Post-quantum KEM | ML-KEM-768 — NIST FIPS 203 |
| Signatures | Ed25519, by a device key |
| Combiner | HKDF-SHA-256, domain-separated, transcript-bound |
| Message encryption | XSalsa20-Poly1305, key and nonce derived together from each message key |
| File encryption | Chunked STREAM over XChaCha20-Poly1305 |
| PIN and vault hashing | Argon2id |
| Recovery phrase | 12 words, generated on the device |

Every primitive runs in one native crypto core written in Rust and shared by iOS and Android, with no JavaScript fallback: a build without the core refuses to start. Every encrypted object names the cipher suite that produced it. Symmetric encryption is deliberately left classical: Grover's algorithm gives only a square-root speed-up against a symmetric cipher, so a 256-bit key retains 128-bit security against a quantum adversary. What genuinely breaks under Shor's algorithm is the *key exchange* — which is precisely the layer that has been hybridized.

### 5.2 The hybrid handshake

Two devices that have never spoken start a session with a PQXDH handshake: the initiator fetches the other device's signed prekey bundle, verifies it against the account's signed device roster, and combines up to six secrets (three or four X25519 exchanges and one or two ML-KEM-768 encapsulations, the extra ones when a one-time prekey is available) under one HKDF with the whole transcript bound into it.

```text
secrets = DH1 ‖ DH2 ‖ DH3 [‖ DH4]     (X25519 legs)
          ‖ KEM1 ‖ KEM2                (ML-KEM-768 legs)
root    = HKDF-SHA-256(ikm = secrets,
                      info = domain ‖ transcript hash)
```

The root is secure as long as *either* family of secrets is secure. A missing one-time prekey is encoded by an explicit omission byte so it cannot be forged as present, small-order X25519 outputs are rejected by name, and the first reply carries a key confirmation. A message carries its handshake until the other device answers.

### 5.3 Direct messages: the post-quantum Triple Ratchet

After the handshake a conversation runs on a **Triple Ratchet** (suite 2, the session suite; every build accepts it): a symmetric chain that gives every message its own key, an X25519 Diffie-Hellman ratchet that turns at every change of direction, and a **sparse post-quantum ratchet** (technically a *braid*). It is an ML-KEM-768 exchange sent in small pieces across ordinary messages, one *epoch* at a time, and mixed into the root key once both sides know it. The sealed ratchet header is 366 bytes (208 of them post-quantum), and a short message in one envelope is 1,411 bytes. Ratchet headers are encrypted, so the message number and the sending device are inside the sealed envelope.

Confidentiality against an adversary who records traffic now and breaks the X25519 exchanges later comes from the handshake's ML-KEM legs and every root key after it. Forward secrecy and post-compromise security through the X25519 ratchet happen at every turn, so compromise of today's keys does not expose yesterday's messages and the session heals after a break-in. *Post-quantum* healing after a state compromise happens at the first turn after an epoch that was drawn after the compromise has completed; in strict alternation an epoch takes 14 messages, so healing takes about 28. We do not claim post-quantum healing in one-way traffic, nor security against an adversary who holds the live state.

- **Per-device sessions.** A message is sealed once for every device on the recipient's verified roster, and once for the sender's own other devices. A roster that goes backwards is refused before its signature is even checked.
- **Anti-rollback.** A send high-water mark is anchored in the platform keychain, outside the sealed session blob, so a restored backup or cloned device refuses to send rather than reuse a keystream.
- **Verification.** A safety number, built on an iterated fingerprint, stays the same while an account's identity is the same, and a separate roster commitment changes when the peer's devices change, because "their identity changed" and "they added a phone" are different facts.
- **Padding.** Every sealed body is padded to a bucket (the Padmé scheme, with at most about 12% overhead), and a chat message is never smaller than 1 KiB, so a ciphertext's size says little about its text. Key and membership messages (sender-key distribution and rotation, archive key shares, session confirmations, key answers) are all padded to one fixed size, so they cannot be told apart from each other by length. Files are Padmé-padded too.

### 5.4 Groups

> In plain words: what each kind of chat protects
>
> - **Direct message.**
>   - Only you and the other person can read these messages. Not even the Orama Network or AnChat can.
>   - They are locked with today's strongest encryption plus post-quantum encryption, built to stay unreadable in the years to come.
>   - The Orama Network carries them without knowing who sent them, and keeps no record of who talks to whom.
>   - Photos, files and voice messages are protected the same way.
>   - Your account needs no phone number and no email.
>   - On your phone, your chats are kept in an encrypted database.
>   - Compare safety codes with the other person to be sure you are talking to the right person.
> - **Private group.**
>   - Only members can read these messages. Not even the Orama Network or AnChat can.
>   - They are locked with today's strongest encryption plus post-quantum encryption, built to stay unreadable in the years to come.
>   - Nobody can find this group or ask to join it. People join only when they are invited.
>   - A new member reads only what was written after the invitation that brought them in. Earlier messages stay sealed to them.
>   - The Orama Network has no list of the members. It only sees how many there are and when that number changes.
>   - Someone who leaves or is removed cannot read anything written after that.
>   - Photos, files and voice messages are protected the same way.
>   - On your phone, your chats are kept in an encrypted database.
> - **Public group.**
>   - Only members can read these messages. Not even the Orama Network or AnChat can. Anyone admitted can read the group's whole history, earlier messages included.
>   - They are locked with today's strongest encryption plus post-quantum encryption, built to stay unreadable in the years to come.
>   - Anyone can find this group and ask to join it.
>   - The Orama Network keeps the list of members, so it can handle join requests and removals. It sees which accounts are members, but not their names or photos.
>   - Someone who leaves or is removed cannot read anything written after that.
>   - Photos, files and voice messages are protected the same way.
>   - On your phone, your chats are kept in an encrypted database.

The technical detail follows.

AnChat has two kinds of group. A **private group** is hidden and invite-only, and the server does not store who is in it: its members, roles, bans, name, picture and rooms are signed by the members and held on their phones, and every message travels as a sealed deposit into each member device's mailbox (section 4.6). Changes to the group are ordered in an **opaque log** (section 5.4.1). A **public group** is findable and joined by request; the server knows which accounts are members and admits them, but it does not see their names, because profiles are sealed, and the history it keeps is sealed too. Messages are end-to-end encrypted in both.

Private groups use **sender keys**. Each member encrypts under their own symmetric chain, and the chain key is delivered to every other member over the pairwise post-quantum sessions above, only to the members of a **verified membership chain**: a hash-chained list in which each link is signed by a member who was already a member in the link before. The server's participant list is never used to decide who receives a key. Every message carries its sender's signature and is shown only under the member who signed it. Because delivery is one deposit per member device at independent moments, a group message can arrive a few seconds later than a direct one.

A member who joins a private group later reads only what was written after the invitation that brought them in; earlier messages stay sealed to them. A sender key rotates when membership changes, and at the next send once the key is 7 days old or has sealed 1,000 messages; it never rotates on a timer. Group delivery is atomic: the key record, the per-member shares and the outbox row that delivers them commit together, so a creator can never send what no one else can read.

The honest limit: sender keys give forward secrecy within a chain, but a group heals after a compromise **only when the sender key rotates** (on any membership change, or at the next send once the key is 7 days old or has sealed 1,000 messages), far more slowly than a direct chat does. A stolen device keeps reading until then.

**Public groups** are a different promise: a publishing space whose messages every member can read and the operator cannot. Messages are sealed under an **archive key**, one symmetric key per era of the membership chain, identified by its own hash and signed per message by the author. The key is handed to each member over the same pairwise post-quantum sessions, so its delivery is post-quantum, and a member who joins reads the history from the start. A key may read for ever, so a public group has no forward secrecy by design: forward secrecy and a readable history cannot both hold for the same messages.

A public group's **membership chain** records every member's role (owner, admin or member) under the signatures, and every member judges each link against the roles of the state before it: only the owner or an admin admits or removes, only the owner removes an admin or changes a role, and the owner changes only by the owner's own hand-over or, when the owner's account vanished, by an admin carrying the vanish as the owner's device signed it. A plain member can sign only a re-key and their own departure. So a member working with a hostile server cannot add anyone, remove anyone or take the group; an admin can admit someone, which is what the role is for. The server holds the same rule and refuses a link no member would accept before it stores it.

### 5.4.1 The private-group log

Private groups keep their changes in an **ordered log** on the server that the server cannot read or attribute. The log is named by 32 random bytes the creator draws, which name no account. Each entry is sealed under the group's own keys, linked to the one before it by hash, and carries a signed group-state link, so members apply changes in one agreed order and a change cannot be silently dropped or reordered.

- **Pseudonymous write tokens.** Each member holds a per-group token key, and the server holds only the current set of token public keys. An append is signed by a token, an admin key or an owner key, and each daily write or read is paid for with an anonymous POPRF token, so the server rate-limits without learning the account.
- **Owner and admin keys.** The owner key, drawn at creation and wrapped to the owner's devices, signs roots (move, transfer, delete), and only the owner can delete the group. Anyone, with or without the optional 6 recovery words, can create and own a private group. The owner key lives on the owner's devices. If the 6 recovery words are set up, a sealed copy of it lets a recovery with no device left bring ownership back; without them, a lost set of devices leaves the group running under its admins.
- **Pair doors in slots.** Members reach one another through the same doors as direct chats; a pair's first door travels in an encrypted per-member slot of the log, and large boxes are stored as rows of their own, so no slot exceeds 16 KiB.
- **Light rekeys, full checkpoints.** An ordinary key rotation carries the wraps and only a hash of each member's recorded keys; a full checkpoint with every public is written every 64 entries or at least every 7 days. At the largest group size a rekey is about half a megabyte.
- **Join floor.** A new member's start is the position of the invitation that brought it in, so it reads only what was said after that invitation.

What the server learns from the log: per group, the member and invitee count of each set, each pseudonym, the kind of each change and its day, and which signing class wrote it; per account, the doors it handed out and the tokens it fetched. It does not learn names, content, member identities or roles. Spaces are not part of the log: they run on server-side membership.

### 5.5 Voice and video calls

**1:1 calls.** A call's signaling (invites, offers, answers, ICE candidates) is sealed to each device of the callee through the same post-quantum handshake and ratchet, with call-specific labels and prekeys, and the sessions exist only in the call's memory. The call's audio and video are protected by DTLS-SRTP between the two devices, whose fingerprints travel inside the authenticated signaling. Media keys are **classical**, not post-quantum. Media is forced through **relay-only ICE** over TURN, so the participants never exchange IP addresses. A call travels like a message: signaling goes through the callee's contact door as deposits sealed to each of the callee's devices. What must survive a dead app (the ring, its end, a decline, the answer) is stored; everything live (ICE candidates, renegotiation, media state) is relayed to a listening device and stored nowhere. The network keeps no call row, no party row and no call topic, and call history lives on the phone only. The ring carries a sealed ring (caller, call id, time) that only the callee's device can open, so the push service sees no caller. A device asks for relay credentials on a socket that holds a capability and nothing else, and the TURN host draws a random subject for each credential, so the relay cannot link a call to an account or two calls to each other; it still sees each pair's addresses and the volume. If the stock of credentials runs out the call is refused by name, never placed without the relay. A device removed from an account keeps its call capabilities for up to 24 hours; the other parties drop it from a call in progress as soon as the removal reaches them.

**Spaces and group calls.** A Space is a live group room carried by a media server (an SFU) that decrypts the media and forwards it. **Space media is not end-to-end encrypted.** Its control frames are sealed to each seated member. Frame-level end-to-end encryption needs a media stack that supports it. The server decides which account ids may start a Space, are seated and are on stage. A Space is started from a public group, because it needs server-side membership.

**Calls of up to four.** A live 1:1 call can grow into a full-mesh call of up to four friends, protected end to end *per pair* as a 1:1 call is. The server decides which account may be added, orders each change by the call's version, and rings and reaps the invitations; it does not carry the media. Adding someone to a call needs a paid plan (Premium or VIP); a Free account makes 1:1 calls.

### 5.6 Attachments

Photos, videos, voice messages and documents are sealed on the device in one streaming format (XChaCha20-Poly1305 over 64 KiB chunks, a fresh key per file, a key-committing header) and padded. The sealed object is uploaded to the Orama Network as a stored file, in parts of 8 MiB, so a retry or a kill resumes from the parts the network already holds. From then on the file is named by a *file id* everywhere (the message, the claim, the release, the download), never by a content id, so the network does not hold an address that identifies the content. The key never travels with the metadata — it is carried **inside the encrypted message body**, so it has the same protection as the message. Beside the key the uploader puts a few *fetch capabilities* for the file's lifetime (four per file, two per thumbnail); a recipient downloads with a capability alone and no credential, so the network never learns which account reads which file. A video's thumbnail is its own padded object with no link to the video. A device that holds no capability asks the author's devices; a member of a public group asks the network, which mints a bounded number. An attachment sent offline is sealed on the phone first and waits in the outbox; each tier has its own largest file size.

### 5.7 Key storage and data at rest

Everything the phone keeps is encrypted, in two tiers. The first tier is what the phone needs while it is locked, so that it can receive deposits, acknowledge its mailbox and ring: one 32-byte wrap key per account, held in the keychain (available after first unlock, this device only), seals the device keys, prekeys and ratchet sessions, and the per-account database is encrypted (SQLCipher) under a key derived from it. The second tier is the history. Message history, file keys, sealed media, the secret derived from the recovery phrase and the account identity secret are sealed under a *history key* that the operating system releases only while the phone is unlocked (iOS Keychain, "when unlocked, this device only"; on Android a hardware-backed Keystore key that requires an unlocked device). What arrives while the phone is locked is sealed to the account's *inbox key* (a hybrid X25519 and ML-KEM-768 seal, write-only: the phone can store it but not read it) and moved into the history when the phone is next unlocked. A message you delete is removed for everyone in the chat, and an offline phone removes it the next time it connects. On each device a deleted message is erased: the body, any held version, attachment rows and their files, reactions and the outbox copy are removed, the database overwrites deleted rows, and the write-ahead log is truncated so earlier page images go too. Profiles are encrypted under a per-user profile key that reaches only related accounts, inside the end-to-end channels, and the server holds only a one-way tag of the username, never the readable name.

Stated residuals. The metadata of the database (who is in which conversation, group and contact names, times, reaction emoji, call history and file names) is still readable by a tool that extracts a phone that has been unlocked at least once since boot. What the Orama Network still holds for the device (undelivered deposits, public-group history under archive keys) can be pulled by someone who extracts a running phone, because to the network that person is the device, until the device is removed from another one. App Lock is a gate inside the app, not a key. Malware running with the app's own privileges, and an unlocked phone in someone's hand, are not defended against. A phone with no secure lock screen gets no benefit from the second tier.

### 5.8 Where the cryptography stops

> - **Direct messages:** forward secrecy and post-compromise security, post-quantum from the first message.
> - **Private groups:** post-quantum protected (the group keys travel over post-quantum sessions) with forward secrecy, healing after a compromise only when the sender key rotates.
> - **Public groups:** unreadable to the operator, readable by every member, key delivered over post-quantum sessions, no forward secrecy by design.
> - **1:1 calls:** signaling is post-quantum, sealed through the same handshake and ratchet as messages; the media is end to end (DTLS-SRTP) with classical keys, not post-quantum. **Space media:** not end-to-end.
> - **Metadata:** the server is not told who sent a message in direct chats and private groups, and keeps no record pairing two accounts. It does see the recipient device, roughly when, and the network address of a connection; see section 9.1.

## 6. Privacy Features

### 6.1 Stealth Mode

Stealth Mode is a single switch that enables six protections at once; each can also be toggled individually: Touch Reveal, Invite Only, Screenshot Block, Voice Mask, Ghost Trail and Wallet Cloak. All six are part of the paid tiers.

| Protection | What it does |
| --- | --- |
| Touch Reveal | Chat content stays blurred until touched — defeats shoulder-surfing and camera-over-shoulder capture in public. |
| Invite Only | Removes the account from search entirely. Reachable only through a rotating invite code the user issues deliberately. |
| Screenshot Block | Blocks screenshots and screen recording of chats at the OS level. |
| Voice Mask | Disguises the voice in outgoing voice messages: the pitch is lowered and a ring modulator is mixed in, with settings drawn at random for each recording and not kept. It makes a voice harder to recognise; it is not shown to be irreversible. Voice memos only, not live calls. |
| Ghost Trail | Suppresses online status, last seen and read receipts, and keeps you out of mentions and the group member list (admins still see you). You stop broadcasting when you are present and what you have read; each conversation can have its own exceptions. Online status and last seen stay hidden everywhere, exceptions included. |
| Wallet Cloak | Keeps you out of your friends' send-crypto list, so being someone's friend does not hand them your wallet address. |

Ghost Trail deserves a note. Presence and read receipts are the most continuously emitted, least examined signal in modern messaging: they publish a timeline of when a person is awake, working, or has just picked up their phone. Turning them off is a larger privacy gain than it appears to be. AnChat deliberately has no typing indicators, for the same reason: a live, keystroke-level signal about what a person is doing right now.

### 6.2 App Lock and the duress PIN

App Lock protects the application when the device itself is already unlocked. One method is chosen: **biometric** (Face ID / Touch ID) or a **4- or 6-digit PIN**. Re-lock timing is configurable — immediately, after one minute, or after five. A PIN is checked with Argon2id and then by a key that never leaves the phone's secure hardware (the Android Keystore or the iOS Secure Enclave), so a copied PIN record cannot be searched off the device; wrong guesses lock the pad on a countdown the clock keeps. While the lock is up, presence and read receipts wait for the unlock. App Lock is an access gate: the encryption of the data does not depend on it.

When PIN is the chosen method, two additional protections become available. They are PIN-only by necessity: both depend on there being more than one valid way to enter, and a fingerprint has no alternate form.

- **Duress PIN** — a second, different PIN that, instead of unlocking, silently runs the chosen erase behind an empty screen, with no signing-out message and nothing that tells it apart from an error. By default the erase removes this device's copy of the account, which can be restored with the recovery phrase together with approval from another device of the account or the 6 recovery words; if chosen, it vanishes the account everywhere (section 6.3). Designed for coerced unlock: a situation where refusing is not a survivable option.
- **Auto-erase after failed attempts** — after a configurable threshold (5, 10 or 15 failures, 10 by default) the same chosen action runs, defending against a device left with someone patient. Both are off by default.

### 6.3 Vanish

Vanish deletes the account and its server-side data, and writes a tombstone that prevents the identity from being silently re-learned by other devices still holding stale references. It is deliberately irreversible. One honest caveat, stated in the app and repeated here: vanishing the account does not affect the blockchain. The recovery phrase still controls any on-chain funds, and on-chain history remains public. Vanish removes a messaging identity, not a financial one.

### 6.4 Push notifications

Push is the most commonly overlooked leak in encrypted messengers, because it usually routes message content through a third party in order to display it. AnChat sends a **content-free wake**: the payload holds a version, a type and a tag the phone computed (for a call, also the sealed ring), and never a name, a group name, any message or preview text, an avatar, an account id or an id shared between the people in a conversation. For an account event the wake carries a position on the recipient's own feed instead of a conversation, message or Space id. One function builds every payload, so no handler can add a field of its own, and a test on every push handler asserts the allowlist.

For direct chats and private groups the wake goes further: it names nothing at all. It says only that something landed in one of the account's mailboxes, the same for every deposit, with no sender, conversation or kind. The phone does the rest. It fetches the event by id or from its mailbox, opens it under the account's own keys and **composes the notification itself**, from the names it already holds and the preview setting of the user. On iOS a Notification Service Extension does this; on the Android APK the notification service does. If the phone cannot (no network, locked keys), it shows a constant placeholder such as "New message" and logs why. In a public group the server reads a mention only to decide which devices to wake and never puts it in the payload; in direct chats and private groups it cannot see mentions, and the phone decides.

The route follows how the app was installed. The **App Store** build uses Apple's APNs, which no iOS application can avoid. The **APK and GrapheneOS** build uses AnChat's **own self-hosted ntfy server**, with no Firebase and nothing passing through Google. The **Google Play** build uses Google's push service and therefore includes Google's push library (Firebase Cloud Messaging); the APK and the iOS build do not include it. An incoming call on iOS is a separate PushKit wake that carries a sealed ring and no account id. In every case Apple or Google still sees that a phone was woken, when, and the type of wake (a deposit, a call ring or an account event such as a group invitation); see section 9.5.

**Topics and capabilities.** Every wake goes to one device. The phone registers a push topic, a random identifier it keeps the secret of, with the Orama Network and names it on its mailbox. Registration, refresh and deletion use a *topic capability* minted under the phone's session (valid for at most seven days, not revocable, and the network keeps no record of the mint) with no credential beside it. Each account on a phone draws its own pair of topics and rotates them about every 30 days. No row in the push store names an account, so Apple, Google and the ntfy server see no user id.

**Catching up.** A phone that lost wakes while it was offline catches up from its own feed. It shows at most the newest five as notifications and one "N new messages" summary for the rest (Android and iPhone). A per-phone setting can hide every name in notifications: "Name" (the default) or "Nothing".

### 6.5 Network-level

Links can be handed to **Tor Browser** directly from the app, so following a URL from a conversation does not have to expose an IP address to the destination. 1:1 calls and calls of up to four are relay-only, so a call never reveals a participant's IP address to the other participants. Only Spaces go through a media server, and there too other participants never receive your IP address.

The Orama platform itself offers a node-to-node relay, through which a client fetches an object via a different node so that the node holding it does not learn the client's address, and a private onion network that hides a wallet's address when it submits chain transactions. These are platform capabilities. AnChat's deposits and fetches travel over the app's own connection to its namespace gateway and do not use them.

### 6.6 Keyboard and clipboard privacy

A keyboard's dictionary, history and cloud sync live outside the app's sandbox, so a word learned from a chat would outlive its ciphertext. Every text field in AnChat asks the keyboard not to learn from what is typed. That is a request the keyboard is expected to honour, not something the app can enforce. On Android dictation is also off by default (on iOS it follows the system setting), and third-party keyboards are refused on iOS. One setting, Keyboard suggestions, off by default, turns suggestions back on after a warning; fields that take a secret, such as the recovery words, ignore it.

## 7. The Wallet

Every account includes a self-custodial multi-chain wallet, powered by [RootWallet](https://rootwallet.io), the AnChat wallet. It is not a connected external wallet — it is derived from the same recovery phrase as the messaging identity. Send and receive on **Solana, Ethereum, Base and Bitcoin**. Additional networks arrive as RootWallet expands. The Solana wallet is free for every account; Ethereum, Base and Bitcoin are part of the paid tiers, enforced on the server.

Balance and activity queries reach chain data through RPC providers. Requests go through AnChat's own proxy, so the RPC provider sees AnChat's key rather than your account. This is a mitigation, not an anonymity guarantee: blockchain data is public, and an address queried is an address observed.

## 8. Economics

### 8.1 Why subscriptions

Every application takes something in order to exist. The realistic options are advertising (which requires the social graph), data licensing (which requires the content or its derivatives), venture subsidy (which defers the question and usually answers it later with one of the first two), or direct payment.

AnChat takes direct payment. The design consequence is the point: when revenue comes from subscriptions, the incentive to accumulate information about users is not merely restrained by policy — it is absent from the model. Nothing improves for the operator by learning more about anyone.

### 8.2 Tiers

|  | Free | Premium | VIP |
| --- | --- | --- | --- |
| Direct messages | Unlimited | Unlimited | Unlimited |
| Private groups | 1 | Unlimited | Unlimited |
| Members per group | 5 | Up to 256 (private) or 1,024 (public) | Up to 256 (private) or 1,024 (public) |
| Storage | 500 MB | 5 GB | 25 GB |
| Largest file | 50 MB | 100 MB | 500 MB |
| Start chats with | Free | Free, Premium | Everyone |
| Start a Space | No | 4 people, 60 min | 100 people, no limit |
| Group calls (up to 4 people, all each other's contacts) | No, 1:1 calls | Yes | Yes |
| Public groups, admins, username, folders, Ethereum / Base / Bitcoin wallets | No | Yes | Yes |
| Stealth tools (Touch Reveal, Invite Only, Screenshot Block, Voice Mask, Ghost Trail, Wallet Cloak) | No | Yes | Yes |

Who can start a chat follows the plan: Free with Free, Premium with Free and Premium, VIP with everyone. A Free account can become friends with a Premium or VIP account only by scanning the friend QR code that person shows them **in person**. Show your QR only to someone next to you: anyone who scans it can add you, whatever their plan.

The core protections described in this document — post-quantum end-to-end encryption, device approval, safety numbers, App Lock, content-free push, relay-only calls and blocking calls — are in the free tier. Paid tiers add capacity and a set of extra tools. Selling the encryption itself as an upgrade would contradict the reason the system exists.

### 8.3 Trials and payment

Payment follows the install channel, because the stores allow only their own billing for digital subscriptions in their apps. On the **App Store** and **Google Play** a subscription is the store's own, claimed and refreshed by the server against the store's API, and the store handles renewal and restore. The store's own trial offer is the trial there. The **direct APK** has no store: it redeems gift codes (stored hashed, rate-limited, never redeemable twice by one account), receives AnChat's own trial (7 days of Premium), once per phone and only for a device that proves it runs the genuine app, and pays in crypto from inside the app, from the AnChat wallet, in USDC, SOL or $ANCHAT on Solana. There is no address to copy and no outside wallet. The payment is a public transaction that links the wallet address to the subscription, and it is final: crypto payments cannot be refunded. The crypto payment code is absent from the store builds, and the build tooling checks this. Each build offers only its own trial.

The server keeps one entitlement per account whatever the source (store, crypto payment, gift, trial, administrator) and the account receives the highest tier across them. A store purchase ties the Apple ID or Google account to the purchase on the store's side; AnChat receives only a random reference it created. A store subscription keeps the grace period the store reports, a crypto subscription has a fixed 7-day grace period, and a gift or an AnChat trial has none.

## 9. What We Do Not Claim

This section exists because a whitepaper that only lists strengths is marketing.

### 9.1 Metadata: what is hidden and what is not

This is the most important limitation in this document. Content is protected cryptographically; metadata is protected in part by design and in part by who runs the infrastructure.

**Message content** is unreadable to an adversary holding the entire database, including the operator and anyone who compels it, because no key capable of decrypting it exists server-side. The same holds for attachments, 1:1 call media and the keys that would unlock them.

**Names.** The server knows accounts only by random ids: it stores no name, username, photo or bio in readable form. Profiles are encrypted on the phone, and a username is kept only as a one-way tag: it reaches the server once, when it is set or changed, to make that tag, and is not stored. The same holds for the Invite Only code, and a search is blinded, so the server does not see what anyone looks for. So where this section says the server sees who, it means random account ids, never names. A public group's name, description and picture are public by design.

**For direct chats and private groups**, the delivery plane (section 4.6) removes the social graph from the server: at rest it holds accounts, devices, mailboxes, padded ciphertexts and times bucketed to the minute, and no row that names two people together. In flight, the deposit arrives on an anonymous socket opened with a door the recipient issued, so the server is not told the sender. What it still learns:

- the **recipient device** of each deposit, and roughly when,
- that one account id holds a door issued by another,
- the existence, devices, prekey pools and subscription tier of each account, and the wallet address that owns it,
- for a private group, nothing of its members, name or rooms.

**What remains correlatable.** Deposit and pull times are minute-bucketed at rest but exact in flight, and the sender's anonymous connection comes from the same network address as its authenticated one. AnChat does not claim to hide that address from the node that serves the connection, and does not claim to defeat an observer who watches both ends of the network at once. Padding to one size class makes such observation less informative; it is not a guarantee.

**Outside the delivery plane:** public groups and Spaces keep server-side membership, as account ids, because the server admits members, keeps a public group's history and seats people in a Space. A one-to-one or group call leaves no record of who called whom on the network: it travels through doors like a message. Push still tells Apple and Google that a phone was woken, when, and the type of wake.

Profile content is encrypted so the server holds no readable names or photos, the directory is closed so a stranger cannot list accounts, and message sizes are padded. For a private group the server sees the ordered opaque log (section 5.4.1) rather than a member list: the pseudonymous token keys of each set (never an account or a name), what kind of change each entry is, the day, and which pseudonym signed it.

### 9.2 Forward secrecy has limits

Direct messages have forward secrecy and post-compromise security. Private groups have forward secrecy within a sender chain and heal only when the sender key rotates (on any membership change, or at the next send once the key is 7 days old or has sealed 1,000 messages), and not at all against an attacker who still controls a device. Public groups give up both by design, in exchange for a history every member can read. A stolen unlocked device exposes what that device could read.

### 9.3 What these claims rest on

Claims in this document describe what the code does and what the formal models show (section 9.9), and nothing more. Weigh them accordingly. No independent security audit has been published yet.

The app, its native modules and its cryptographic core are free software under the GNU Affero General Public License, version 3, with an exception for app stores. The server code is under the Business Source License 1.1: it may be read, built and tested but not run in production, and each version becomes available under the AGPL-3.0 four years after it is published. See [anchat.io/licences](https://anchat.io/licences).

### 9.4 Traffic analysis is not addressed

Deposits are padded to size classes, but there is no cover traffic. An adversary observing the network can see that a device is communicating, when, and roughly how much.

### 9.5 iOS push traverses Apple

Unavoidable on the platform. Apple learns that a wake was sent to a phone, when, and its type, and the Google Play build tells Google the same. Neither learns content, sender or conversation, because none is in the payload; for direct chats and private groups the wake says only that a deposit arrived, not whether it is a message, a reaction or a receipt. The APK build reaches only AnChat's own ntfy server.

### 9.6 Crypto payments are public

This concerns only the direct APK, where a subscription is paid in crypto (USDC, SOL or $ANCHAT). Such a payment is a permanent public record on the blockchain linking a wallet address to a subscription event. That transparency is what makes it verifiable, and it is not private. Subscriptions paid through the App Store or Google Play are not on a blockchain.

### 9.7 Spaces are not end-to-end encrypted

Spaces pass through a media server that decrypts and forwards audio and video, so a Space is protected on the way to that server and from it, but not end to end. Treat a Space as you would a public room: say there what you would be comfortable saying in front of the group. 1:1 calls and group calls of up to four people are end-to-end encrypted (a full mesh, end to end per pair).

### 9.8 Decentralization is not a claim of unaccountability

The Orama Network is a peer-to-peer network of nodes. The security argument does not depend on any node being out of reach: what a node holds is ciphertext, because plaintext is never present on the server side.

### 9.9 What the formal models do and do not show

We checked seven symbolic models of the protocol with ProVerif 2.05, an automatic tool that searches for attacks by an adversary who controls the network and can read, replay and rewrite anything it sees. "Proved" here means one thing: the tool found no attack in the stated model against the stated adversary. A symbolic model treats the primitives as perfect. It does not check the code. Every model comes with a check that it is not empty: the event a property is about must be reachable in an honest run, and for every property a deliberately broken variant (a leaked key, a dropped check, a reused blind) must make it fail with an attack trace. Appendix C lists the models.

- **Sealed deposit:** secrecy and authenticity of the body hold unless both the delivery key and the pairwise session key are leaked. If both are leaked, an attacker can replay a genuine sender certificate on a forged body within its day, because the certificate is bound to the recipient device and the day, not to the body.
- **Sender anonymity:** the Orama Network, which mints the doors and carries every deposit, cannot tell who deposits through a given door, also against an adversary with a quantum computer. This is identity-hiding per door, not unlinkability: deposits through one door can be linked to each other, by design. It fails if the sender hint were outside the seal, if the delivery key leaks, or if the hand-over of a door were in the clear.
- **Blind intro tokens:** the issuer cannot link a spent token to the account it was issued to. The month of a token is a handle the issuer can steer: an issuer that answers two accounts with different months can tell their spends apart, so the anonymity set is the accounts that used the same month.
- **Handshake:** secrecy and authentication of the first message and agreement on the key confirmation, with forward secrecy and against an adversary who records everything and later recovers every X25519 secret. A quantum adversary present during the run defeats the authentication, which is classical; we claim confidentiality against a passive quantum adversary only.
- **Ratchet:** forward secrecy of earlier messages after the state is stolen, and healing after the compromise against an adversary who is passive once it ends. The message in flight at the theft is lost. Healing against an adversary who stays active with the stolen state is not claimed.
- **Suite 2 braid:** in one scripted run of two epochs, with a quantum adversary who steals the whole state once, the message after the second epoch is secret and authentic; the first epoch's message is lost, as the specification says.

Not covered: header encryption; the erasure code codeword by codeword; ML-KEM implicit rejection; the gate and mutual-knowledge rule as invariants over every interleaving; more than two epochs; an active adversary holding the state; time and expiry; counting, budgets and one-time spends; revocation and the device-list chain; traffic analysis; groups, calls, device linking, profiles and one-time prekeys; and the code itself.

## Appendix A — Cryptographic Parameters

| Parameter | Value |
| --- | --- |
| ML-KEM variant | ML-KEM-768 (FIPS 203, k = 3) |
| ML-KEM public key | 1184 bytes |
| ML-KEM secret key | 2400 bytes (derived from a 64-byte seed) |
| ML-KEM ciphertext | 1088 bytes |
| ML-KEM shared secret | 32 bytes |
| X25519 key size | 32 bytes |
| KDF | HKDF-SHA-256, domain-separated |
| Handshake | PQXDH: three X25519 legs and one ML-KEM-768 leg, plus a fourth and a second when a one-time prekey is available; transcript-bound |
| Ratchet | Triple Ratchet (suite 2): symmetric chains, an X25519 ratchet that turns at every change of direction, and a sparse ML-KEM-768 braid in small pieces across messages; encrypted headers |
| Message AEAD | XSalsa20-Poly1305, 24-byte nonce derived with the key from each message key |
| Group messages | Sender-key chains, delivered over pairwise sessions; rotation at the next send once the key is 7 days old or has sealed 1,000 messages |
| File cipher | STREAM over XChaCha20-Poly1305, per-file key |
| Signatures | Ed25519 (device keys) |
| Padding | Padmé (at most about 12% overhead), chat messages at least 1 KiB; key and membership messages one fixed size; files Padmé |
| Call signaling | Handshake and ratchet above, ephemeral per call |
| Call media | 1:1: DTLS-SRTP over a TURN relay (classical). Spaces: DTLS-SRTP to an SFU (not end-to-end) |
| Delivery | Sealed deposits (hybrid X25519 + ML-KEM-768 seal, device-signed sender certificate) into mailboxes through recipient-issued doors, one size class |
| First contact | One-time blind (POPRF) intro token |
| Anonymous tokens | RFC 9497 POPRF, one pinned public key per purpose (intro, lookup, device link, group-log write and read) |
| Deposit size class | 8,192 bytes; at most 8 classes |
| Suite 2 sealed ratchet header | 366 bytes (208 post-quantum); a short message in one envelope is 1,411 bytes |
| Sender certificate | Valid one day; accepted by the network within 15 minutes of its sealing |
| Mailbox retention and bounds | 30 days; 4,096 deposits per door, 4,096 for the intro and friend-QR doors together, 100,000 per mailbox |
| Push topic capability | At most 7 days; a topic registration lasts 30–31 days and is renewed about every 7 |
| TURN credentials | A stock of 2 kept; about 120 calls a day per device; random subject per credential |
| Stored file | Parts of 8 MiB; 4 fetch capabilities per file and 2 per thumbnail, for the file's lifetime |
| Devices per account | 5 |
| Recovery phrase | BIP-39, 12 words; the derived secret in OS secure storage |

## Appendix B — Glossary

**AEAD** — Authenticated Encryption with Associated Data; encryption that also detects tampering.

**Ratchet** — a key schedule that moves forward with every message, so old keys are gone and a new exchange locks out an attacker who once held a key.

**Roster** — an account's signed, versioned list of its current devices.

**Forward secrecy** — the property that compromising today's keys does not expose yesterday's messages.

**Harvest-now, decrypt-later** — recording encrypted traffic today to decrypt it once quantum computers exist.

**HKDF** — HMAC-based Key Derivation Function; turns shared secrets into uniform keys.

**Hybrid KEM** — combining a classical and a post-quantum key exchange so that both must be broken.

**Idempotency key** — an identifier ensuring a retried operation is executed once.

**KEM** — Key Encapsulation Mechanism; establishes a shared secret using a public key.

**Local-first** — the device's own database is authoritative; the network syncs it in the background.

**Outbox** — the durable local queue of writes awaiting transmission.

**Raft** — the consensus algorithm replicating the distributed database.

**TURN relay** — an intermediary that forwards call media so participants never exchange IP addresses.

## References

1. NIST FIPS 203 — *Module-Lattice-Based Key-Encapsulation Mechanism Standard*, 2024.
2. NIST SP 800-56C Rev. 2 — *Recommendation for Key-Derivation Methods in Key-Establishment Schemes*.
3. *PQXDH: A Post-Quantum Extended Diffie-Hellman Key Agreement Protocol*, 2023.
4. *The Double Ratchet Algorithm*, 2016, and *The X3DH Key Agreement Protocol*, 2016.
5. D. J. Bernstein — *Curve25519: New Diffie-Hellman Speed Records*, PKC 2006.
6. P. W. Shor — *Polynomial-Time Algorithms for Prime Factorization and Discrete Logarithms on a Quantum Computer*, SIAM J. Comput., 1997.
7. L. K. Grover — *A Fast Quantum Mechanical Algorithm for Database Search*, STOC 1996.
8. Orama Network
9. AnChat documentation — [anchat.io/docs](https://anchat.io/docs)

## Appendix C — Formal models

Seven symbolic models, checked with ProVerif 2.05. Each has a check that its events are reachable and planted breaks that must turn its properties false (section 9.9).

| Model | What it checks | Result |
| --- | --- | --- |
| Sealed deposit | Secrecy of the body and authentication of the sender | Holds; fails when the delivery key and the session key are both leaked, or a quantum adversary also has the ML-KEM delivery key |
| Sender anonymity | The network cannot tell who deposits through a door | Holds, also against a quantum adversary; fails if the hint is outside the seal, the delivery key leaks, or the door hand-over is in the clear |
| Intro tokens | The issuer cannot link a spent token to the account it was issued to | Holds; fails if the proof is not checked or a blind is reused; an issuer that steers the month can split the anonymity set |
| Handshake (PQXDH) | Secrecy, authentication and key confirmation of the first message | Holds, with forward secrecy and against recorded traffic; fails if a prekey or a handshake secret is kept, a check is dropped, or a quantum adversary is present during the run |
| Ratchet, forward secrecy | Earlier messages stay secret after the state is stolen | Holds; fails if a message key, an old root or the first turn's secrets are kept |
| Ratchet, healing | The session heals after the compromise ends | Holds against a passive adversary; the message in flight is lost; fails if a ratchet key is reused |
| Suite 2 braid | Post-quantum healing through the root, in one run of two epochs | Holds; the first epoch's message is lost; fails if an epoch secret is not mixed or its randomness predates the compromise |
