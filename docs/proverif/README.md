# ProVerif models: sealed sender, doors, intro tokens, sessions and suite 2

Seven symbolic (Dolev-Yao) models of what the protocol specification (to be
published) promises for sealed sender, recipient-issued doors, blind intro
tokens, a 1:1 session and the suite-2 braid's composition with the root. Each
model is one file under `models/`, its variants are flags inside it, and every
query and every variant is listed with the verdict it must give in
`manifest.json`.

**What "proved" means here, and only here:** ProVerif 2.05 found no attack in
the stated model against the stated adversary, unbounded sessions where the
model replicates a role and the one scripted run where it does not. A symbolic
model treats primitives as perfect (a hash is a random oracle, ML-KEM a perfect
KEM, Ed25519 unforgeable unless its key is given away). It does not check the
code: the trace table below says which function each rule stands for, and
nothing proves the function implements the rule. It says nothing about
anything in "Not covered".

## How to run

```bash
proverif -help | head -1                       # Proverif 2.05
node scripts/proverif-check.mjs                # every model, every variant; exit 1 on any surprise
node scripts/proverif-check.mjs --record       # the same, and rewrite results.json
node scripts/proverif-check.mjs --only deposit.pv
pnpm test -- proverif-models                   # no ProVerif needed: holds results.json to the models
```

ProVerif is not a dependency of the app. One way to install it is to build
the opam source of `proverif.2.05` without its GUI (`./build -nointeract`;
the opam package itself wants gtk2) and put the binary on your `PATH`. The
check exits 2 when `proverif` (or `$PROVERIF`) is not runnable: nothing was
run, nothing is claimed.

CI does not run ProVerif. It runs the spec (`tests/specs/proverif-models.test.ts`,
in the Jest job), which holds the recorded `results.json` to the model files
and the manifest; the verdicts themselves come from a run on a developer's
machine.

## Non-vacuity

A model that proves nothing looks exactly like a model that proves something.
So the check refuses (`scripts/proverif-lib.cjs`, `judgeManifest`), before any
run, a manifest in which:

1. a security query has no **reachability query** beside it — the event the
   query is about must actually happen in the honest run (`query event(E)`,
   ProVerif's `not event(E)` is **false** = reached);
2. a security query is not expected **true** in the base model, or has no
   **planted break** (`kind: "break"`): a leaked key, a dropped check, a
   reused blind, a key not erased — that MUST make it **false** (ProVerif
   found a trace);
3. a base run or a break of a trace model does not keep the honest run
   reachable (a break that stops the run would "pass" for the wrong reason);
4. an equivalence model has no base run expected to hold, has no break that
   yields a **distinguishing trace** (`"cannot be proved"` without a trace is
   not accepted as a break), or has no reachability run of each projected
   side;
5. a loss the protocol states (`role: "stated-loss"`) is not FOUND by the base
   model — if the model cannot find the attack the protocol admits, its
   adversary is weaker than the one described.

`tests/specs/proverif-models.test.ts` adds, without ProVerif: every flag a
variant sets exists in the model and changes it (a flag that selects nothing
would be a break that breaks nothing); every flag in a model is run; the
recorded results are of the current files (sha256) and equal the manifest;
every label a model names is the literal string in the file the model cites,
and is named in this README.

In the braid model each message has its own private channel, so a party cannot
read back its own output or take one message for another.

## Results (ProVerif 2.05, Apple M3, 2026-12-03 UTC)

`results.json` holds every verdict and run time. Summary (`T` proved, `F`
attack trace found, `≡` equivalence holds, `≢` distinguishing trace):

| Model | Base | Breaks (each must turn its query to F / ≢) | Other variants |
|---|---|---|---|
| `deposit.pv` | S_body_secret T, S_sender_auth T, R_accept reached | delivery+session key leaked: both F; session leaked + no signature check / no binding check / no hint check: S_sender_auth F; quantum + session leaked + ML-KEM delivery key leaked: both F | strength: delivery key leaked → both T; session leaked → both T; each check removed alone → T (redundant while the session holds). assumption: quantum + session leaked → secrecy T, auth F (no PQ authentication claimed) |
| `sender_anonymity.pv` | ≡ | hint outside the seal ≢; delivery key leaked ≢; hand-over names its holder ≢; quantum + ML-KEM key leaked ≢ | strength: quantum adversary ≡. Both sides reach acceptance of A's and C's deposits |
| `intro_token.pv` | ≡ | proof not checked ≢; blind reused ≢ | residual: server steers one account's month ≢. Both sides reach the spend |
| `pqxdh_dm.pv` | S_msg_secret T, S_msg_auth T, S_kc_agree T; both reached | signed prekey not erased: secrecy F; HNDL + ML-KEM prekey not erased: secrecy F; no identity check: auth F, kc F; no confirmation check: kc F | strength: HNDL (every X25519 secret recovered after the run) → all T. assumption: quantum during the run → all F (not claimed) |
| `ratchet_fs.pv` | m1, m2, m3 T; reached | message key kept: m3 F; old root kept: m2, m3 F; first turn's secrets kept: all F | — |
| `ratchet_pcs.pv` | m4 T; stated loss m3 found; reached | ratchet key reused after the compromise: m4 F | assumption: adversary active with the stolen state → m4 F (not claimed) |
| `suite2_braid.pv` | S_pq_pcs T, S_pq_auth T; stated loss (epoch 1) found; reached | epoch secret not mixed: both F; E(2)'s randomness from before the compromise: both F; K(2)'s ML-KEM key leaked: both F | — |

Whole run: a little over two minutes on that machine (each PQXDH variant
takes 10-16 s, the DH ratchet variants 3-10 s, the rest under 5 s).

## The models

**1. `deposit.pv`** — the deposit and its sender certificate. An honest sender seals deposits to
any device the roster serves (honest B, or C whose keys the adversary holds);
two layers as built: the pairwise session (abstracted to one key per device
pair) carrying the body and the sender certificate (the certificate is
extension 1 of the sealed layer, inside the ratchet seal), and the hybrid
outer seal to the delivery key with the `anchat-deposit-v1` info binding the
mailbox and both delivery keys (the code's info also carries the wire version
and the delivery key's id). B checks what a symbolic adversary can meet, in
the code's order: the box, the session the hint names, hint = certificate
sender, the credential's signature, the recipient binding. The certificate's
roster version, the device's standing and every time check are not modelled.

**2. `sender_anonymity.pv`** — sealed sender through doors. The adversary
is the server: it knows both doors and carries every deposit. A holds door d1
and C holds d2. The hand-over of a door is not a message in the model: each
contact holds its door from the start, and one break adds a hand-over that
names its holder outside any seal. Diff-equivalence: d1 is A's on
the left, C's on the right. Proved: the server cannot tell who deposits through
d1. Identity-hiding per door, not unlinkability: deposits through one door are
linkable to each other by design.

**3. `intro_token.pv`** — RFC 9497 POPRF. The
adversary is the issuer (it holds the root key and sees which account asks for
which blinded element). U1 and U2 are issued one token each; the left spends
U1's, the right U2's. The DLEQ proof is checked against the root pinned in the
build, tweaked by the month's info.

**4. `pqxdh_dm.pv`** — the PQXDH handshake and its key confirmation. Initiator
(replicated, to any peer) and responder (replicated) with no one-time prekey —
the case the adversary can force. Phase 1 leaks both identity keys and
both signing keys after the run (forward secrecy); HNDL additionally leaks every
X25519 secret, the signed prekey's and the ephemerals' included. The first
message's key is one KDF of `RK0`, and the key confirmation travels in the
clear (the code seals it).

**5. `ratchet_fs.pv`, `ratchet_pcs.pv`** — the suite-2 ratchet's turns with
`mix_epoch = 0`, one message per chain. Three turns after the handshake, then A's state is stolen (FS); or A's
state is stolen after two turns and the session goes on with fresh keys (PCS).
The healing turns' public keys reach the peer unchanged (one private channel
each) and are read by the adversary: healing is claimed against an adversary
that is passive once the compromise ends.

**6. `suite2_braid.pv`** — suite 2: the root mixing, the
mutual-knowledge rule and the gate, in one run of two epochs with alternating
roles. The adversary is quantum (every turn's DH output is its own)
and steals A's whole state — the root and epoch 1's ML-KEM seed — once. B
encapsulates epoch 1, A confirms `mac_e`, turns and mixes it (it knows B holds
`s_1`); B, holding `s_1`, accepts the turn, and only then samples epoch 2's key
(the gate); A encapsulates with fresh randomness; B confirms, turns and mixes
epoch 2; A accepts the turn naming epoch 2 and opens the message. Proved: that
message is secret and authentic; found: epoch 1's message is lost, as the protocol
states. `set preciseActions = true` is set: without it
ProVerif 2.05 answers "cannot be proved" for some queries of two of the
breaks instead of reconstructing a trace.

## Trace table: rule or label → code

Each label is checked by the spec against the file the model cites for it
(literal string match). The function names are a reading aid; no check holds
them.

| Model element | Code |
|---|---|
| `L_deposit` = `"anchat-deposit-v1"`, `hkdf(salt0, (X25519, ML-KEM ss), info)` | `src/data/crypto/v2/deposit.ts`: `depositInfo`, `sealDepositWith`, `openDeposit` |
| `L_cert` = `"anchat-sender-cert-v1"`, the certificate body | `src/data/crypto/v2/senderCert.ts`: `certBody`, `mintSenderCert` |
| `L_binding` = `"anchat-sender-cert-binding-v1"`, `recipient_binding` | `senderCert.ts`: `recipientBinding`; check `SENDER_CERT_MISBOUND` in `verifySenderCert` |
| hint = certificate sender (`NO_HINT_CHECK`) | `verifySenderCert`: `SENDER_HINT_MISMATCH`, `SENDER_SESSION_MISMATCH` |
| credential signature (`NO_SIG_CHECK`) | `verifySenderCert`: `SENDER_CERT_BAD_SIGNATURE`; called from `src/infrastructure/delivery/deliveryPorts.ts` and `groupDeposit.ts` |
| certificate inside the session's seal | `src/data/crypto/v2/sealedLayer.ts` (extension 1) |
| doors minted with the server, handed to a contact | `serverless/door-mint/function.go`; `src/infrastructure/delivery/doorKeeper.ts`: `queueHandover`, `handOverDoors`, `handoverDue`; the server's gate `serverless/oramahost/doorgate.go`: `DoorGate`, `JudgeDoor` |
| `L_intro_key` = `"anchat-intro-key-v1:"`, the month's POPRF info | `src/data/crypto/v2/introToken.ts`: `tokenInfo`, `prepareTokenIssue`, `finishIntroIssue` (proof against `pinnedTokenRoot`), `correctedIntroKeyEpoch` (the residual) |
| `L_intro_root` = `"anchat-intro-root-v1"`, blind evaluation and redemption | `serverless/introvoprf/poprf.go`: `DeriveIntroRoot`, `BlindEvaluateBatch`, `VerifyToken`; `serverless/oramahost/doorgate.go`: `AckUnlessIntroTokenGenuine` |
| `L_pqxdh` = `"anchat-pqxdh-msg-v3"`, transcript and `RK0` | `src/data/crypto/v2/pqxdh.ts`: `transcriptHash`, `deriveSessionRoot`, `initiateHandshake`, `respondToHandshake` |
| `L_kc` = `"anchat-kc-v2"`, key confirmation | `pqxdh.ts`: `keyConfirmation`, `keyConfirmationMatches` |
| `L_prekey` = `"anchat-prekey-v5"`, the signed prekey bytes | `src/data/crypto/v2/canonical.ts` (`LABEL_PREKEY`) |
| the initiator's identity key is the one its credential carries (`NO_IDENTITY_CHECK`) | `src/core/use-cases/messages/decryptDirectMessage.ts`: `judgeInitiator`, after `respondToHandshake` |
| `L_root_s2` = `"anchat-root-ratchet-s2-v1"`, `root(RK, dh_out, x, (label, mix_epoch))` | `src/data/crypto/v2/ratchetRoot.ts`: `deriveRootSuite2`; `src/data/crypto/v2/ratchetSessionS2.ts`: `turnWith` |
| `nck` / `mk` (chain step) | `src/data/crypto/v2/ratchetChain.ts`: `stepChain` |
| `L_aead_s2` = `"anchat-msg-aead-s2-v1"`, body under the message key, header as associated data | `ratchetSessionS2.ts`: `messageAeadS2`, `encryptS2`, `decryptS2` |
| `L_epoch_tr` = `"anchat-pq-epoch-transcript-v1"`, `H_e` | `src/data/crypto/v2/pqBraid.ts`: `epochTranscriptHash` |
| `L_epoch` = `"anchat-pq-epoch-v1"`, `L_epoch_mac` = `"anchat-pq-epoch-mac-v1"`, `s_e`, `mac_e` and its check | `pqBraid.ts`: `deriveEpoch`, `receiveBlock` (`pq-epoch-confirmation-failed`) |
| who mixes when; the gate | `pqBraid.ts`: `mixForTurn`, `acceptTurn`, `receiveMessage`, `ownsKeyOf` |
| `L_session_id` = `"anchat-session-id-v2"` | `src/data/crypto/v2/ratchetSession.ts`: `sessionIdFrom` |

Query ids: `S_body_secret`, `S_sender_auth`, `R_accept` (deposit);
`R_accept_A`, `R_accept_C` (sender anonymity); `R_spent` (intro token);
`S_msg_secret`, `S_msg_auth`, `S_kc_agree`, `R_accept`, `R_confirmed` (PQXDH);
`S_fs_m1`, `S_fs_m2`, `S_fs_m3`, `R_a_got_m3` (FS); `S_pcs_m4`, `L_pcs_m3`,
`R_b_got_m4` (PCS); `S_pq_pcs`, `S_pq_auth`, `L_epoch1_lost`, `R_a_got_e2`
(braid). Each one's claim is in `manifest.json`.

## What the modelling showed

- **The sender certificate authenticates nothing on its own while the session
  holds.** Removing the signature, binding or hint check alone leaves
  `S_sender_auth` true: the session the hint names already authenticates the
  body. Each check becomes load-bearing only once that session's key is known
  (the three `session_leaked_*` breaks). And the certificate binds **no body
  digest and no session** (`certBody`): with both the session key and the
  delivery key leaked, a genuine certificate read out of one deposit is reused
  on a forged body (`delivery_and_session_leaked`). The code bounds that reuse
  by the certificate's window of one day; time is not modelled.
- **No post-quantum authentication anywhere modelled.** The deposit's
  certificate and PQXDH's implicit authentication rest on Ed25519 and X25519; a
  quantum adversary present during a run defeats both (`quantum_active`,
  `quantum_session_leaked`). The claim is confidentiality against a *passive*
  quantum adversary only, which is what `hndl` checks; the model makes the
  boundary explicit.
- **The month of an intro token is a linking handle the server can steer.**
  `correctedIntroKeyEpoch` takes a month the server names, bounded to the
  device's own ±1; a server that answers two accounts with different months
  separates their spends (`server_steers_month`). The anonymity set is the
  accounts that used the same month.
- **Healing needs a passive adversary after the compromise.** The DH half is
  machine-checked (`active_healing` fails, as expected). The braid model
  assumes the same and has no variant that drops it, so for the braid this is
  an assumption, not a result.

## Not covered

No claim is made for any of these; none is checked here.

- **Header encryption** and the header keys: headers are
  modelled as associated data in the clear. The metadata the encrypted header
  hides is not a property of any model here.
- **The erasure code, codeword by codeword**: a stream is one value
  once all its codewords arrived; loss, reordering, the stall rule and
  the bounds are the vector specs' (`tests/specs/pq-braid.test.ts`,
  `tests/specs/ratchet-session-s2.test.ts`), not ProVerif's.
- **ML-KEM's implicit rejection and the binding of `K` to the ciphertext**
  (Cremers–Dax–Medinger): the symbolic KEM has neither, so `mac_e`'s
  job (catching a wrong `K` before it splits the roots) and the transcript's
  binding are not tested by any break; `mac_e` is modelled as a check that
  passes for an honest exchange.
- **The gate and the mutual-knowledge rule as invariants**: the braid model is
  one scripted run that follows them; it does not explore a peer that mixes
  early, two unmixed epochs, or `pq-mix-refused`. Those are the subject of
  `tests/specs/pq-braid.test.ts`.
- **More than two epochs, bursts, the epoch-0 handshake chain**, and a
  compromise of B rather than A.
- **An active adversary holding the state** (not claimed by the protocol).
- **Time**: certificate validity windows, `sealed_at`, `DEPOSIT_STALE`,
  `SENDER_CERT_EPOCH_SKEW`, door expiry, key rotation schedules.
- **Counting and budgets**: intro-token one-time spend, daily budgets, door
  quotas, `MAILBOX_FULL`, rate limits; token unforgeability (a "one-more"
  property ProVerif does not express).
- **Revocation and standing**: the roster is a trusted
  table in every model; the roster chain, co-signatures, rollback and
  equivocation are not modelled.
- **Traffic analysis**: IP, timing, sizes and padding, the push wake, the
  mailbox's bookkeeping, per-door counters. Sender anonymity here is about
  what the server sees of a deposit's bytes and its door only.
- **Groups** (sender keys, the group log, archive keys), **calls**, **device
  linking**, **profiles**, **one-time prekeys** (modelled absent), **suite 1**
  and the move between suites.
- **The code itself**: the trace table maps rules to functions; it does not
  prove the functions implement them. The vectors (`tests/vectors/`) and specs
  are what tie code to bytes.
