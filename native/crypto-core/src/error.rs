//! One error type for the whole surface.
//!
//! Variants are kept apart on purpose (the rule: "Two different facts
//! must never share one representation"): a checked-and-failed RNG is not an
//! RNG nobody checked; a failed authentication is not a malformed input; a
//! parameter the KDF refuses is not a fault in it. The TS facade maps each to
//! its own class so a log line says which one it was.

#[derive(Debug, thiserror::Error, uniffi::Error)]
pub enum CoreError {
    /// The boot-time check ran and the entropy source failed it.
    #[error("RNG health check failed: {reason}")]
    RngUnhealthy { reason: String },

    /// Key material was asked for before the boot-time check had passed.
    #[error("keygen attempted before the boot-time RNG check passed")]
    RngNotChecked,

    /// The platform CSPRNG itself returned an error.
    #[error("the platform CSPRNG failed: {reason}")]
    RngFailed { reason: String },

    /// A byte string had the wrong length for what it is.
    #[error("{what} must be {expected} bytes, got {got}")]
    InvalidLength {
        what: String,
        expected: u32,
        got: u32,
    },

    /// An input that has the right shape and is refused anyway (an ML-KEM
    /// public key that fails FIPS 203 validation, a count out of range, ...).
    #[error("invalid input: {reason}")]
    InvalidInput { reason: String },

    /// An AEAD tag did not verify: the wrong key, or the bytes were altered.
    #[error("authentication failed")]
    AuthenticationFailed,

    /// The KDF refused its parameters (outside what this core will run).
    #[error("KDF parameters refused: {reason}")]
    KdfParams { reason: String },

    /// A sealed local blob whose first byte is zero. Zero is not a suite (an
    /// absent field, a zeroed column), so such a blob is malformed, not unknown.
    #[error("sealed blob names no cipher suite")]
    MissingSuite,

    /// The suite byte outside a sealed blob's box is not the one inside it: the
    /// outer byte, which no key authenticates, was edited. Tamper, not "unknown".
    #[error("sealed blob declares cipher suite {declared} but is bound to {bound}")]
    SuiteMismatch { declared: u8, bound: u8 },

    /// A worker thread died. Never a normal outcome.
    #[error("internal fault: {reason}")]
    Internal { reason: String },

    /// A VOPRF answer is well formed and its DLEQ proof does not verify under the
    /// pinned public key: the server evaluated under another key, or the answer
    /// was altered. Apart from `AnswerMalformed`: a server that misbehaved is not
    /// one that misspoke. (The two come last so the variants before them keep
    /// their ordinals in the generated bindings.)
    #[error("the VOPRF proof does not verify under the pinned public key")]
    ProofInvalid,

    /// The server's VOPRF answer does not decode: a count that is not the
    /// request's, an evaluated element or a proof scalar that is not a canonical
    /// encoding. Apart from `InvalidInput`, which is the CALLER's own argument
    /// (its state, the pinned key): the server's bytes are not the app's.
    #[error("the VOPRF answer is malformed: {reason}")]
    AnswerMalformed { reason: String },

    /// A plaintext that does not fit the class a `seal_to_key` was asked for.
    /// Its own fact: the caller chose a class too small for what it seals, which is
    /// neither a malformed input nor a fault. (Appended, like the two before it, so
    /// the earlier variants keep their ordinals.)
    #[error("a plaintext of {length} bytes does not fit its class, which holds {capacity}")]
    PlaintextTooLarge { length: u32, capacity: u32 },

    /// Sealed bytes no sealer of this build makes, judged before or after the key:
    /// shorter than a header and a tag, a non-canonical or degenerate ephemeral key,
    /// or (inside an AUTHENTICATED box, so the sealer's own doing) a pad that is not
    /// the one encoding of its data. Apart from "not mine" (`SealOpening::NotMine`),
    /// which is no error at all.
    #[error("sealed bytes are malformed: {reason}")]
    SealMalformed { reason: String },

    /// A seal names a cipher suite this build cannot read: a fact about the
    /// READER (protocol suite registry, `cipherSuite.ts`), not about the bytes.
    /// Zero is `MissingSuite`, never this.
    #[error("sealed bytes use cipher suite {suite}, which this version cannot read")]
    SuiteUnsupported { suite: u8 },

    /// Suite 2's braid (`pq-ek-mismatch`): the encapsulation
    /// key's vector `t̂`, hashed with `ρ`, is not the `H(ek)` its header named. The
    /// key that arrived is not the key that was announced. (Appended, like the
    /// variants before it, so the earlier ones keep their ordinals.)
    #[error("the ML-KEM key vector does not hash to the header's H(ek)")]
    PqEkMismatch,

    /// Suite 2's braid (`pq-ek-invalid`): the whole encapsulation key fails
    /// FIPS 203's encapsulation-key check (a coefficient not reduced mod q). Apart
    /// from `PqEkMismatch`: a key announced honestly that no keygen makes.
    #[error("the ML-KEM encapsulation key fails the FIPS 203 check")]
    PqEkInvalid,

    /// Suite 2's braid: the `c1` already sent is not the one
    /// this header and `m` make, so a `c2` would complete another exchange than the
    /// one in flight. The header `c1` was made under and the key decoded later
    /// differ (or the caller handed another `m`); no `c2` and no `K` are given.
    #[error("the c1 sent is not the one this ML-KEM key header and m make")]
    PqC1Mismatch,
}

pub(crate) fn len_exact(what: &str, bytes: &[u8], expected: usize) -> Result<(), CoreError> {
    if bytes.len() != expected {
        return Err(CoreError::InvalidLength {
            what: what.to_string(),
            expected: expected as u32,
            got: bytes.len() as u32,
        });
    }
    Ok(())
}

/// Copy a slice into a fixed array after checking its length.
pub(crate) fn fixed<const N: usize>(what: &str, bytes: &[u8]) -> Result<[u8; N], CoreError> {
    len_exact(what, bytes, N)?;
    let mut out = [0u8; N];
    out.copy_from_slice(bytes);
    Ok(out)
}
