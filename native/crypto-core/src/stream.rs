//! The one format of every encrypted file (version 2): an attachment on the storage network AND a file this
//! device keeps at rest under `accounts/`. The STREAM construction
//! (Hoang–Reyhanitabar–Rogaway–Vizár, RustCrypto `aead::stream`, `EncryptorBE32`
//! / `DecryptorBE32`) over XChaCha20-Poly1305, in chunks of 64 KiB of plaintext.
//!
//! ```text
//! header (65) = magic "ANCHFILE" (8) ‖ version 0x02 (1) ‖ suite (1) ‖ chunk bytes, u32 BE (4)
//!             ‖ nonce prefix (19) ‖ key check (32)
//! okm (64)    = HKDF-SHA-256(ikm = file key, salt = none,
//!                            info = "anchat-file-stream-v2" ‖ header[0..33])
//! stream key  = okm[0..32]          key check = okm[32..64]
//! L           = the plaintext's length;  P = padme(L + 8)
//! stream      = plaintext (L) ‖ zeros (P − 8 − L) ‖ u64 BE (L)
//! chunk i     = XChaCha20-Poly1305(stream key,
//!                                  nonce = prefix ‖ u32 BE(i) ‖ last flag (1),
//!                                  aad = the whole header, ≤ 64 KiB of the stream) ‖ tag (16)
//! file        = header ‖ chunk 0 ‖ … ‖ chunk n-1, n = ceil(P / 64 KiB)
//! ```
//!
//! WHY NO LENGTH IN THE HEADER, AND WHY PADMÉ. Version 1 stated the
//! plaintext's length in the clear and sized the object by it to the byte: the
//! storage network, and anyone who saw an upload, read a file's exact size, which
//! names a known file. Version 2 pads the stream to a Padmé length (`padme.rs`)
//! and carries the true length INSIDE the last chunk, authenticated with it. The
//! object's size says only the padded length; the size of a sealed file is a
//! function of the padded length alone: `65 + P + 16 · ceil(P / 65536)`.
//!
//! The last chunk always holds the whole length: for `P < 65536` it is the only
//! chunk, and for `P ≥ 65536` Padmé leaves at least 11 low bits zero, so the last
//! chunk carries 2048 bytes or more.
//!
//! THE LAYOUT IS READ FROM THE OBJECT'S SIZE. `n` and `P` follow from the size,
//! and a size no canonical `P` produces is `Malformed` before a chunk is opened.
//! A size that is canonical but not this stream's (a cut at a chunk boundary, a
//! chunk removed, a chunk added after a full last chunk) is named when its chunks
//! are opened: `Truncated`, `ChunkDropped`, `TrailingData`. The stream's own end
//! is the last flag of STREAM and the length it carries: a length that is not the
//! one Padmé pads to `P`, or a nonzero byte in the padding, is
//! `PaddingNotCanonical`, so no two objects say the same plaintext.
//!
//! WHY A KEY CHECK. The header is the AAD of every chunk, so a header from
//! another stream makes every chunk fail — and so does the wrong key. Without a
//! value that commits to the key, the two are one fact on the bytes. The key
//! check (an HKDF output over the header's fields) says, before any chunk is
//! touched, whether the header is a genuine one under this key: if it is not,
//! the key is wrong or the header was edited; if it is and its body does not
//! open, the header belongs to another stream. It also makes the format
//! key-committing: no ciphertext opens under two keys.
//!
//! Version 1 objects are refused by name (`FileVersionRetired`): no v1 reader is
//! kept (no compatibility is owed).
//!
//! The file is the unit, not memory: `encrypt_file` / `decrypt_file` /
//! `reencrypt_file` read and write paths a chunk at a time on a worker thread,
//! so a 500 MB file never crosses the JS bridge and never sits whole in memory
//! on either side of it. `encrypt_bytes` / `decrypt_bytes` are the same format
//! for what the app already holds in memory (a rendered thumbnail, a fetched
//! avatar).
//!
//! An output is written beside its target and renamed into place only once the
//! last chunk authenticated: a refusal leaves no partial plaintext, and a reader
//! never meets a half-written file.

use std::fs::{self, File};
use std::io::{self, Cursor, Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};

use chacha20poly1305::aead::generic_array::typenum::Unsigned;
use chacha20poly1305::aead::generic_array::GenericArray;
use chacha20poly1305::aead::stream::{
    DecryptorBE32, EncryptorBE32, NewStream, StreamBE32, StreamPrimitive,
};
use chacha20poly1305::aead::AeadCore;
use chacha20poly1305::{KeyInit, XChaCha20Poly1305};
use hkdf::Hkdf;
use sha2::{Digest, Sha256};
use subtle::ConstantTimeEq;
use zeroize::Zeroizing;

use crate::error::CoreError;
use crate::padme::padme;
use crate::rng;
use crate::worker::run_blocking;

/// The first eight bytes of every file this format writes.
pub const FILE_MAGIC: [u8; 8] = *b"ANCHFILE";
/// The AES-256-GCM envelope this format replaces (`ANCHGCM1`). Refused
/// by name, never read: the namespace and every device are reset with it.
const LEGACY_ENVELOPE_MAGIC: [u8; 8] = *b"ANCHGCM1";
pub const FILE_FORMAT_VERSION: u8 = 2;
/// Version 1 (a length in the clear, no padding): refused by name, never read.
const RETIRED_FORMAT_VERSION: u8 = 1;
/// Plaintext bytes per chunk. The only size this build writes or reads: a header
/// naming another is refused, so a forged header cannot make a reader allocate.
pub const FILE_CHUNK_BYTES: usize = 64 * 1024;
/// The true length, a u64 BE, is the stream's last eight bytes.
const LENGTH_BYTES: u64 = 8;

type Aead = XChaCha20Poly1305;
type Stream = StreamBE32<Aead>;

// Read from the crates that define them, as symmetric.rs does: never a second
// copy of a primitive's size.
const TAG_BYTES: usize = <<Aead as AeadCore>::TagSize as Unsigned>::USIZE;
const NONCE_BYTES: usize = <<Aead as AeadCore>::NonceSize as Unsigned>::USIZE;
const STREAM_OVERHEAD_BYTES: usize =
    <<Stream as StreamPrimitive<Aead>>::NonceOverhead as Unsigned>::USIZE;
/// What of the 24-byte XChaCha nonce STREAM leaves to the file: 19 bytes.
pub const NONCE_PREFIX_BYTES: usize = NONCE_BYTES - STREAM_OVERHEAD_BYTES;
const KEY_CHECK_BYTES: usize = 32;
const KEY_BYTES: usize = 32;

// Offsets of the header's fields.
const AT_VERSION: usize = 8;
const AT_SUITE: usize = 9;
const AT_CHUNK: usize = 10;
const AT_PREFIX: usize = 14;
/// Everything before the key check: what the key check covers.
const FIELDS_BYTES: usize = AT_PREFIX + NONCE_PREFIX_BYTES;
pub const FILE_HEADER_BYTES: usize = FIELDS_BYTES + KEY_CHECK_BYTES;
const CHUNK_SEALED_BYTES: usize = FILE_CHUNK_BYTES + TAG_BYTES;
const KDF_INFO: &[u8] = b"anchat-file-stream-v2";
/// How far past its own position a chunk is looked for when the diagnosis asks
/// whether chunks were removed: each step is two AEADs of one chunk, on the
/// failure path only.
const MAX_DIAGNOSED_DROP: u32 = 16;

/// Every way a file of this format can be refused, one variant per fact
/// (the rule: "Two different facts must never share one representation").
#[derive(Debug, thiserror::Error, uniffi::Error)]
pub enum FileCryptoError {
    /// A path could not be opened, read, written or renamed.
    #[error("{operation} failed: {reason}")]
    Io { operation: String, reason: String },
    /// The file being sealed changed size while it was read.
    #[error("the file changed while it was being sealed")]
    InputChanged,
    /// The file key is not 32 bytes.
    #[error("a file key is 32 bytes, got {got}")]
    InvalidKey { got: u32 },
    /// The suite the caller seals or reads under is zero, which is no suite.
    #[error("no cipher suite was named for the file")]
    NoSuiteNamed,
    /// The AES-256-GCM envelope (`ANCHGCM1`) of the format before this one.
    #[error("the file is an AES-GCM envelope of the retired format")]
    LegacyEnvelope,
    /// The file does not begin with this format's magic (nor the retired one's).
    #[error("the file is not one this format wrote")]
    NotASealedFile,
    /// Version 1 of this format (its length in the clear, unpadded): retired.
    #[error("the file is of format version 1, which is retired")]
    FileVersionRetired,
    #[error("format version {version} is not one this build reads")]
    UnsupportedVersion { version: u8 },
    /// The header's suite byte is zero: stripped, not unknown.
    #[error("the file names no cipher suite")]
    MissingSuite,
    /// The header names a suite other than the one the reader expects. Whether
    /// it is one the app knows (tamper) or not (update the app) is the app's
    /// registry's fact, asked by the caller.
    #[error("the file declares cipher suite {declared}, the reader expects {expected}")]
    UnexpectedSuite { declared: u8, expected: u8 },
    #[error("a chunk of {chunk_bytes} bytes is not one this build reads")]
    UnsupportedChunkSize { chunk_bytes: u32 },
    /// The file ends inside its header.
    #[error("the file ends inside its header")]
    HeaderTruncated,
    /// The key check does not verify: the wrong key, or a header that was edited.
    #[error("the header does not authenticate under this key")]
    HeaderAuthenticationFailed,
    /// The header is a genuine one under this key, of another stream: no chunk
    /// of the body opens under it.
    #[error("the header belongs to another stream")]
    HeaderSwapped,
    /// No padded stream is `sealed_bytes` long: the object was cut or extended
    /// to a size this format never writes.
    #[error("no sealed file is {sealed_bytes} bytes long")]
    Malformed { sealed_bytes: u64 },
    /// The stream authenticated, and its padding is not the one Padmé writes:
    /// a length past the padding, a nonzero padding byte, or a length padded
    /// to another size.
    #[error("the stream's padding is not canonical")]
    PaddingNotCanonical,
    /// The file ends before its last chunk does: `chunks` chunks authenticated.
    #[error("the stream ends after {chunks} chunks, before its last one")]
    Truncated { chunks: u32 },
    /// `extra_bytes` follow the chunk flagged last.
    #[error("{extra_bytes} bytes follow the last chunk")]
    TrailingData { extra_bytes: u64 },
    /// The chunk at `index` is the stream's chunk `index + count`: `count` were removed.
    #[error("{count} chunk(s) were removed before chunk {index}")]
    ChunkDropped { index: u32, count: u32 },
    /// The chunk at `index` is the stream's chunk `found`.
    #[error("chunk {index} is the stream's chunk {found}: the chunks were reordered")]
    ChunkReordered { index: u32, found: u32 },
    /// The chunk at `index` opens at no position: its bytes were altered.
    #[error("chunk {index} does not authenticate")]
    ChunkTampered { index: u32 },
    #[error("encryption attempted before the boot-time RNG check passed")]
    RngNotChecked,
    #[error("the platform CSPRNG failed: {reason}")]
    RngFailed { reason: String },
    /// A worker thread died, or the core refused itself. Never a normal outcome.
    #[error("internal fault: {reason}")]
    Internal { reason: String },
}

impl From<CoreError> for FileCryptoError {
    fn from(e: CoreError) -> Self {
        match e {
            CoreError::RngNotChecked => FileCryptoError::RngNotChecked,
            CoreError::RngFailed { reason } | CoreError::RngUnhealthy { reason } => {
                FileCryptoError::RngFailed { reason }
            }
            other => FileCryptoError::Internal {
                reason: other.to_string(),
            },
        }
    }
}

fn io_err(operation: &str) -> impl Fn(io::Error) -> FileCryptoError + '_ {
    move |e| FileCryptoError::Io {
        operation: operation.to_string(),
        reason: e.to_string(),
    }
}

fn internal(reason: &str) -> FileCryptoError {
    FileCryptoError::Internal {
        reason: reason.to_string(),
    }
}

/// What sealing a file produced.
#[derive(Debug, uniffi::Record)]
pub struct SealedFile {
    /// The 65-byte header (it carries the nonce prefix; no secret).
    pub header: Vec<u8>,
    /// The plaintext's true length, for the sealer only: the object does not say it.
    pub plain_bytes: u64,
    pub sealed_bytes: u64,
    /// SHA-256 of the plaintext, computed as it streamed through.
    pub plain_sha256: Vec<u8>,
}

/// What opening a file produced.
#[derive(Debug, uniffi::Record)]
pub struct OpenedFile {
    pub plain_bytes: u64,
    pub plain_sha256: Vec<u8>,
}

/// The format's sizes, for a caller that states them (the docs, a spec).
#[derive(Debug, uniffi::Record)]
pub struct FileFormat {
    pub header_bytes: u32,
    pub chunk_bytes: u32,
    pub tag_bytes: u32,
}

#[uniffi::export]
pub fn file_format() -> FileFormat {
    FileFormat {
        header_bytes: FILE_HEADER_BYTES as u32,
        chunk_bytes: FILE_CHUNK_BYTES as u32,
        tag_bytes: TAG_BYTES as u32,
    }
}

/// Bytes an output file carries around the sealed stream: the frame of a
/// `multipart/form-data` body, so the upload can stream the file as it is
/// (NSURLSession's `uploadTask(fromFile:)`, OkHttp's file body) instead of a
/// transport reading it into memory to frame it. Not sealed and not secret.
#[derive(Debug, uniffi::Record)]
pub struct FileFrame {
    pub head: Vec<u8>,
    pub tail: Vec<u8>,
}

// --- the layout ----------------------------------------------------------------

/// The padded stream of a file: its length `P` and its chunk count `n`.
#[derive(Clone, Copy, Debug)]
struct Layout {
    padded: u64,
    chunks: u32,
}

impl Layout {
    /// The layout a plaintext of `plain_bytes` is sealed in.
    fn of_plain(plain_bytes: u64) -> Result<Self, FileCryptoError> {
        let padded = plain_bytes
            .checked_add(LENGTH_BYTES)
            .filter(|x| *x < 1 << 62)
            .map(padme)
            .ok_or_else(|| internal("a file too long to seal"))?;
        let chunks = u32::try_from(padded.div_ceil(FILE_CHUNK_BYTES as u64))
            .map_err(|_| internal("more chunks than a stream can count"))?;
        Ok(Layout { padded, chunks })
    }

    /// The layout an object of `sealed_bytes` has, if a padded stream has that
    /// size (`n = ⌈(size − 65)/65552⌉`, `P = size − 65 − 16n`, `n = ⌈P/65536⌉`,
    /// `P ≥ 8`, `padme(P) = P`).
    fn of_sealed(sealed_bytes: u64) -> Option<Self> {
        let body = sealed_bytes.checked_sub(FILE_HEADER_BYTES as u64)?;
        let n = body.div_ceil(CHUNK_SEALED_BYTES as u64);
        let padded = body.checked_sub(TAG_BYTES as u64 * n)?;
        let canonical = n >= 1
            && padded >= LENGTH_BYTES
            && padded.div_ceil(FILE_CHUNK_BYTES as u64) == n
            && padme(padded) == padded;
        let chunks = u32::try_from(n).ok()?;
        canonical.then_some(Layout { padded, chunks })
    }

    fn sealed_bytes(&self) -> u64 {
        FILE_HEADER_BYTES as u64 + self.padded + TAG_BYTES as u64 * self.chunks as u64
    }

    /// The stream bytes of chunk `i`: a full chunk, or what the last one holds.
    fn chunk_bytes(&self, i: u32) -> usize {
        if i + 1 == self.chunks {
            (self.padded - (self.chunks as u64 - 1) * FILE_CHUNK_BYTES as u64) as usize
        } else {
            FILE_CHUNK_BYTES
        }
    }
}

/// The size of the sealed file of `plain_bytes` of plaintext:
/// `65 + P + 16 · ⌈P / 65536⌉`, `P = padme(plain_bytes + 8)`.
#[uniffi::export]
pub fn sealed_file_size(plain_bytes: u64) -> u64 {
    Layout::of_plain(plain_bytes)
        .map(|l| l.sealed_bytes())
        .unwrap_or(u64::MAX)
}

// --- the header ------------------------------------------------------------

struct Keys {
    header: [u8; FILE_HEADER_BYTES],
    stream: Stream,
}

fn key_of(key: &[u8]) -> Result<Zeroizing<[u8; KEY_BYTES]>, FileCryptoError> {
    if key.len() != KEY_BYTES {
        return Err(FileCryptoError::InvalidKey {
            got: key.len() as u32,
        });
    }
    let mut out = Zeroizing::new([0u8; KEY_BYTES]);
    out.copy_from_slice(key);
    Ok(out)
}

/// The stream of a header's fields and its key check.
fn derive(key: &[u8; KEY_BYTES], fields: &[u8]) -> (Stream, [u8; KEY_CHECK_BYTES]) {
    let mut info = Vec::with_capacity(KDF_INFO.len() + fields.len());
    info.extend_from_slice(KDF_INFO);
    info.extend_from_slice(fields);
    let mut okm = Zeroizing::new([0u8; KEY_BYTES + KEY_CHECK_BYTES]);
    Hkdf::<Sha256>::new(None, &key[..])
        .expand(&info, okm.as_mut())
        .expect("64 bytes is a valid HKDF-SHA-256 output length");
    let mut check = [0u8; KEY_CHECK_BYTES];
    check.copy_from_slice(&okm[KEY_BYTES..]);
    let stream = Stream::from_aead(
        Aead::new(GenericArray::from_slice(&okm[..KEY_BYTES])),
        GenericArray::from_slice(&fields[AT_PREFIX..FIELDS_BYTES]),
    );
    (stream, check)
}

fn new_header(
    key: &[u8; KEY_BYTES],
    suite: u8,
    prefix: &[u8; NONCE_PREFIX_BYTES],
) -> Result<Keys, FileCryptoError> {
    if suite == 0 {
        return Err(FileCryptoError::NoSuiteNamed);
    }
    let mut header = [0u8; FILE_HEADER_BYTES];
    header[..AT_VERSION].copy_from_slice(&FILE_MAGIC);
    header[AT_VERSION] = FILE_FORMAT_VERSION;
    header[AT_SUITE] = suite;
    header[AT_CHUNK..AT_PREFIX].copy_from_slice(&(FILE_CHUNK_BYTES as u32).to_be_bytes());
    header[AT_PREFIX..FIELDS_BYTES].copy_from_slice(prefix);
    let (stream, check) = derive(key, &header[..FIELDS_BYTES]);
    header[FIELDS_BYTES..].copy_from_slice(&check);
    Ok(Keys { header, stream })
}

/// Read and judge a header, in the order a reader can act on it: the magic,
/// the version, the suite, the chunk size (all before any key is used), then
/// the key check.
fn read_header<R: Read>(
    src: &mut R,
    key: &[u8; KEY_BYTES],
    expected_suite: u8,
) -> Result<Keys, FileCryptoError> {
    if expected_suite == 0 {
        return Err(FileCryptoError::NoSuiteNamed);
    }
    let mut header = [0u8; FILE_HEADER_BYTES];
    let got = read_full(src, &mut header).map_err(io_err("read the header"))?;
    if got < FILE_MAGIC.len() {
        let seen = &header[..got];
        return Err(if !seen.is_empty() && FILE_MAGIC.starts_with(seen) {
            FileCryptoError::HeaderTruncated
        } else {
            FileCryptoError::NotASealedFile
        });
    }
    if header[..AT_VERSION] == LEGACY_ENVELOPE_MAGIC {
        return Err(FileCryptoError::LegacyEnvelope);
    }
    if header[..AT_VERSION] != FILE_MAGIC {
        return Err(FileCryptoError::NotASealedFile);
    }
    if got < FILE_HEADER_BYTES {
        return Err(FileCryptoError::HeaderTruncated);
    }
    match header[AT_VERSION] {
        FILE_FORMAT_VERSION => {}
        RETIRED_FORMAT_VERSION => return Err(FileCryptoError::FileVersionRetired),
        version => return Err(FileCryptoError::UnsupportedVersion { version }),
    }
    let suite = header[AT_SUITE];
    if suite == 0 {
        return Err(FileCryptoError::MissingSuite);
    }
    if suite != expected_suite {
        return Err(FileCryptoError::UnexpectedSuite {
            declared: suite,
            expected: expected_suite,
        });
    }
    let mut chunk = [0u8; 4];
    chunk.copy_from_slice(&header[AT_CHUNK..AT_PREFIX]);
    let chunk_bytes = u32::from_be_bytes(chunk);
    if chunk_bytes as usize != FILE_CHUNK_BYTES {
        return Err(FileCryptoError::UnsupportedChunkSize { chunk_bytes });
    }
    let (stream, check) = derive(key, &header[..FIELDS_BYTES]);
    if !bool::from(check[..].ct_eq(&header[FIELDS_BYTES..])) {
        return Err(FileCryptoError::HeaderAuthenticationFailed);
    }
    Ok(Keys { header, stream })
}

/// Fill `buf` from `src` until it is full or the source ends; how much was read.
fn read_full<R: Read + ?Sized>(src: &mut R, buf: &mut [u8]) -> io::Result<usize> {
    let mut filled = 0;
    while filled < buf.len() {
        match src.read(&mut buf[filled..]) {
            Ok(0) => break,
            Ok(n) => filled += n,
            Err(e) if e.kind() == io::ErrorKind::Interrupted => continue,
            Err(e) => return Err(e),
        }
    }
    Ok(filled)
}

// --- sealing -----------------------------------------------------------------

/// Where a chunk of the padded stream goes: a file, memory, or another stream.
/// It receives the whole stream (padding and length included); the opener says
/// the true length once the last chunk authenticated.
trait ChunkSink {
    fn chunk(&mut self, stream: &[u8], last: bool) -> Result<(), FileCryptoError>;
}

/// Seals the padded stream it is handed, a chunk at a time, into `out`.
struct Sealer<W: Write> {
    out: W,
    header: [u8; FILE_HEADER_BYTES],
    layout: Layout,
    encryptor: Option<EncryptorBE32<Aead>>,
    buf: Zeroizing<Vec<u8>>,
    stream_bytes: u64,
    sealed_bytes: u64,
}

impl<W: Write> Sealer<W> {
    fn new(mut out: W, keys: Keys, layout: Layout) -> Result<Self, FileCryptoError> {
        out.write_all(&keys.header)
            .map_err(io_err("write the header"))?;
        Ok(Sealer {
            out,
            header: keys.header,
            layout,
            encryptor: Some(keys.stream.encryptor()),
            buf: Zeroizing::new(Vec::with_capacity(CHUNK_SEALED_BYTES)),
            stream_bytes: 0,
            sealed_bytes: FILE_HEADER_BYTES as u64,
        })
    }

    /// The output, its header and its sealed size, once the last chunk is in.
    fn finish(mut self) -> Result<(W, Vec<u8>, u64), FileCryptoError> {
        if self.encryptor.is_some() || self.stream_bytes != self.layout.padded {
            return Err(internal(
                "a sealed stream was finished before its last chunk",
            ));
        }
        self.out.flush().map_err(io_err("flush the sealed file"))?;
        Ok((self.out, self.header.to_vec(), self.sealed_bytes))
    }
}

impl<W: Write> ChunkSink for Sealer<W> {
    fn chunk(&mut self, stream: &[u8], last: bool) -> Result<(), FileCryptoError> {
        if !last && stream.len() != FILE_CHUNK_BYTES {
            return Err(internal("a chunk before the last is not full"));
        }
        let refused = || internal("the stream refused to seal a chunk");
        self.buf.clear();
        self.buf.extend_from_slice(stream);
        if last {
            let encryptor = self.encryptor.take().ok_or_else(refused)?;
            encryptor
                .encrypt_last_in_place(&self.header, &mut *self.buf)
                .map_err(|_| refused())?;
        } else {
            self.encryptor
                .as_mut()
                .ok_or_else(refused)?
                .encrypt_next_in_place(&self.header, &mut *self.buf)
                .map_err(|_| refused())?;
        }
        self.out
            .write_all(&self.buf)
            .map_err(io_err("write a sealed chunk"))?;
        self.stream_bytes += stream.len() as u64;
        self.sealed_bytes += (stream.len() + TAG_BYTES) as u64;
        Ok(())
    }
}

/// Fill `out`, the stream bytes at `offset`, from the plaintext `src` (hashed as
/// it is read), the zeros of the padding and the length.
fn fill_stream_chunk<R: Read>(
    src: &mut R,
    out: &mut [u8],
    offset: u64,
    plain_bytes: u64,
    layout: Layout,
    hash: &mut Sha256,
) -> Result<(), FileCryptoError> {
    let end = offset + out.len() as u64;
    let file_len = (plain_bytes.clamp(offset, end) - offset) as usize;
    if read_full(src, &mut out[..file_len]).map_err(io_err("read the plaintext"))? != file_len {
        return Err(FileCryptoError::InputChanged);
    }
    hash.update(&out[..file_len]);
    let length = plain_bytes.to_be_bytes();
    let at_length = layout.padded - LENGTH_BYTES;
    for (k, byte) in out[file_len..].iter_mut().enumerate() {
        let at = offset + (file_len + k) as u64;
        *byte = if at < at_length {
            0
        } else {
            length[(at - at_length) as usize]
        };
    }
    Ok(())
}

/// Seal the `plain_bytes` that `src` yields, padded, and refuse a source that
/// yields another amount (a file that grew or shrank while it was read). The
/// plaintext's SHA-256.
fn seal_stream<R: Read, W: Write>(
    src: &mut R,
    sealer: &mut Sealer<W>,
    plain_bytes: u64,
) -> Result<Vec<u8>, FileCryptoError> {
    let layout = sealer.layout;
    let mut buf = Zeroizing::new(vec![0u8; FILE_CHUNK_BYTES]);
    let mut hash = Sha256::new();
    let mut offset = 0u64;
    for i in 0..layout.chunks {
        let size = layout.chunk_bytes(i);
        fill_stream_chunk(
            src,
            &mut buf[..size],
            offset,
            plain_bytes,
            layout,
            &mut hash,
        )?;
        sealer.chunk(&buf[..size], i + 1 == layout.chunks)?;
        offset += size as u64;
    }
    if read_full(src, &mut buf[..1]).map_err(io_err("read the plaintext"))? != 0 {
        return Err(FileCryptoError::InputChanged);
    }
    Ok(hash.finalize().to_vec())
}

// --- opening -----------------------------------------------------------------

/// The plaintext's SHA-256 while its length is not known yet: everything up to
/// the last nonzero byte seen is hashed, a run of zeros after it waits. Once the
/// last chunk names `L`, the zeros up to `L` are hashed too; everything after
/// the last nonzero byte must lie at or past `L` (the padding is zero).
struct PlainHash {
    hash: Sha256,
    /// Stream bytes seen so far.
    offset: u64,
    /// The offset after the last nonzero byte: what has been hashed.
    hashed: u64,
}

impl PlainHash {
    fn new() -> Self {
        PlainHash {
            hash: Sha256::new(),
            offset: 0,
            hashed: 0,
        }
    }

    fn zeros(&mut self, count: u64) {
        let zeros = [0u8; 4096];
        let mut left = count;
        while left > 0 {
            let take = left.min(zeros.len() as u64) as usize;
            self.hash.update(&zeros[..take]);
            left -= take as u64;
        }
    }

    fn feed(&mut self, bytes: &[u8]) {
        if let Some(k) = bytes.iter().rposition(|&b| b != 0) {
            let at = self.offset + k as u64;
            self.zeros(self.offset - self.hashed);
            self.hash.update(&bytes[..=k]);
            self.hashed = at + 1;
        }
        self.offset += bytes.len() as u64;
    }

    /// The hash of the first `plain_bytes`, or None when a nonzero byte lies past them.
    fn finish(mut self, plain_bytes: u64) -> Option<Vec<u8>> {
        if self.hashed > plain_bytes {
            return None;
        }
        self.zeros(plain_bytes - self.hashed);
        Some(self.hash.finalize().to_vec())
    }
}

/// Hands each opened chunk of the stream `keys` was read from to `sink`, in
/// order; nothing reaches the sink that did not authenticate, and the last chunk
/// only once its length and padding were judged canonical. `key` is the
/// reader's, for the diagnosis of a chunk that does not open.
fn open_stream<R: Read + Seek, S: ChunkSink>(
    src: &mut R,
    total: u64,
    key: &[u8; KEY_BYTES],
    keys: Keys,
    sink: &mut S,
) -> Result<OpenedFile, FileCryptoError> {
    let header = keys.header;
    let layout = Layout::of_sealed(total).ok_or(FileCryptoError::Malformed {
        sealed_bytes: total,
    })?;
    let mut decryptor: Option<DecryptorBE32<Aead>> = Some(keys.stream.decryptor());
    let mut buf = Zeroizing::new(Vec::with_capacity(CHUNK_SEALED_BYTES));
    let mut plain = PlainHash::new();
    for i in 0..layout.chunks {
        let last = i + 1 == layout.chunks;
        let size = layout.chunk_bytes(i) + TAG_BYTES;
        buf.resize(size, 0);
        let got = read_full(src, &mut buf[..]).map_err(io_err("read a sealed chunk"))?;
        let opened = got == size
            && if last {
                decryptor
                    .take()
                    .is_some_and(|d| d.decrypt_last_in_place(&header, &mut *buf).is_ok())
            } else {
                decryptor
                    .as_mut()
                    .is_some_and(|d| d.decrypt_next_in_place(&header, &mut *buf).is_ok())
            };
        if !opened {
            return Err(diagnose(src, key, &header, layout, total, i));
        }
        if !last {
            plain.feed(&buf);
            sink.chunk(&buf, false)?;
            continue;
        }
        let content = buf.len() - LENGTH_BYTES as usize;
        let mut length = [0u8; LENGTH_BYTES as usize];
        length.copy_from_slice(&buf[content..]);
        let plain_bytes = u64::from_be_bytes(length);
        plain.feed(&buf[..content]);
        let canonical = plain_bytes <= layout.padded - LENGTH_BYTES
            && padme(plain_bytes + LENGTH_BYTES) == layout.padded;
        let plain_sha256 = canonical
            .then(|| plain.finish(plain_bytes))
            .flatten()
            .ok_or(FileCryptoError::PaddingNotCanonical)?;
        sink.chunk(&buf, true)?;
        return Ok(OpenedFile {
            plain_bytes,
            plain_sha256,
        });
    }
    Err(internal("a stream of no chunks"))
}

/// A probe at a stated position, for the diagnosis: the same stream the reader
/// used, asked statelessly.
struct Probe {
    stream: Stream,
}

impl Probe {
    fn opens(&self, header: &[u8], position: u32, last: bool, ciphertext: &[u8]) -> bool {
        let mut scratch = Zeroizing::new(ciphertext.to_vec());
        self.stream
            .decrypt_in_place(position, last, header, &mut *scratch)
            .is_ok()
    }

    /// The position (and its last flag) at which `ciphertext` opens, searching `0..n`.
    fn position_of(&self, header: &[u8], n: u32, ciphertext: &[u8]) -> Option<(u32, bool)> {
        if ciphertext.len() < TAG_BYTES {
            return None;
        }
        (0..n).find_map(|j| {
            if self.opens(header, j, false, ciphertext) {
                Some((j, false))
            } else if self.opens(header, j, true, ciphertext) {
                Some((j, true))
            } else {
                None
            }
        })
    }
}

/// The sealed bytes at chunk `index`'s place in `layout`.
fn bytes_at<R: Read + Seek>(
    src: &mut R,
    layout: Layout,
    index: u32,
) -> Result<Vec<u8>, FileCryptoError> {
    let start = FILE_HEADER_BYTES as u64 + index as u64 * CHUNK_SEALED_BYTES as u64;
    src.seek(SeekFrom::Start(start))
        .map_err(io_err("read a sealed chunk"))?;
    let mut buf = vec![0u8; layout.chunk_bytes(index) + TAG_BYTES];
    let got = read_full(src, &mut buf).map_err(io_err("read a sealed chunk"))?;
    buf.truncate(got);
    Ok(buf)
}

/// Name why chunk `i` did not open, where the chunk found there actually
/// belongs. Only the failure path pays for it: each probe is two AEADs of at
/// most a chunk, `n + MAX_DIAGNOSED_DROP` positions per chunk asked.
fn diagnose<R: Read + Seek>(
    src: &mut R,
    key: &[u8; KEY_BYTES],
    header: &[u8; FILE_HEADER_BYTES],
    layout: Layout,
    total: u64,
    i: u32,
) -> FileCryptoError {
    // The header's stream, again: the reader's own one was consumed.
    let probe = Probe {
        stream: derive(key, &header[..FIELDS_BYTES]).0,
    };
    let search = layout.chunks.saturating_add(MAX_DIAGNOSED_DROP);
    let last_index = layout.chunks - 1;
    let at = |src: &mut R, index: u32| bytes_at(src, layout, index);
    let ciphertext = match at(src, i) {
        Ok(c) => c,
        Err(e) => return e,
    };
    match probe.position_of(header, search, &ciphertext) {
        // The stream goes on past this file's last chunk: cut at a chunk boundary.
        Some((j, false)) if j == i && i == last_index => {
            FileCryptoError::Truncated { chunks: i + 1 }
        }
        // The stream ended here, and more chunks follow it.
        Some((j, true)) if j == i => FileCryptoError::TrailingData {
            extra_bytes: total
                - (FILE_HEADER_BYTES as u64 + (i as u64 + 1) * CHUNK_SEALED_BYTES as u64),
        },
        Some((j, _)) if j > i => {
            // Removed chunks shift every later one by the same count, down to the
            // file's last chunk, which is still the stream's last.
            let shift = j - i;
            let last_shifted = at(src, last_index)
                .is_ok_and(|c| probe.opens(header, last_index + shift, true, &c));
            if last_shifted {
                FileCryptoError::ChunkDropped {
                    index: i,
                    count: shift,
                }
            } else {
                FileCryptoError::ChunkReordered { index: i, found: j }
            }
        }
        Some((j, _)) => FileCryptoError::ChunkReordered { index: i, found: j },
        None if i == 0 && layout.chunks >= 2 => {
            // The header is genuine (its key check verified). If the next chunk
            // opens somewhere under it, the first was altered; if nothing of the
            // body opens under it, the header is another stream's.
            let next = at(src, 1).ok();
            match next.and_then(|c| probe.position_of(header, search, &c)) {
                Some(_) => FileCryptoError::ChunkTampered { index: 0 },
                None => FileCryptoError::HeaderSwapped,
            }
        }
        // A one-chunk stream under another stream's genuine header cannot be
        // told from a one-chunk stream whose only chunk was altered.
        None => FileCryptoError::ChunkTampered { index: i },
    }
}

/// Read the header under `key` and open the stream behind it into `sink`.
fn open_all<R: Read + Seek, S: ChunkSink>(
    src: &mut R,
    total: u64,
    key: &[u8; KEY_BYTES],
    expected_suite: u8,
    sink: &mut S,
) -> Result<OpenedFile, FileCryptoError> {
    let keys = read_header(src, key, expected_suite)?;
    open_stream(src, total, key, keys, sink)
}

// --- file plumbing ---------------------------------------------------------------

static PART_COUNTER: AtomicU64 = AtomicU64::new(0);

/// A file beside `target`, renamed onto it by `commit` and deleted if dropped
/// uncommitted: a refused open leaves no plaintext behind, and a reader of
/// `target` never meets half of it.
struct PartFile {
    path: PathBuf,
    target: PathBuf,
    committed: bool,
}

impl PartFile {
    fn create(target: &Path) -> Result<(Self, File), FileCryptoError> {
        let n = PART_COUNTER.fetch_add(1, Ordering::Relaxed);
        let mut name = target.as_os_str().to_owned();
        name.push(format!(".{}-{n}.part", std::process::id()));
        let path = PathBuf::from(name);
        let file = File::create(&path).map_err(io_err("create the output"))?;
        Ok((
            PartFile {
                path,
                target: target.to_path_buf(),
                committed: false,
            },
            file,
        ))
    }

    fn commit(mut self, file: File) -> Result<(), FileCryptoError> {
        file.sync_all().map_err(io_err("sync the output"))?;
        drop(file);
        fs::rename(&self.path, &self.target).map_err(io_err("move the output into place"))?;
        self.committed = true;
        Ok(())
    }
}

impl Drop for PartFile {
    fn drop(&mut self) {
        if !self.committed {
            // Drop cannot fail. A part of a plaintext left by a failed delete is
            // under `plain/`, which the app's sweep empties.
            let _ = fs::remove_file(&self.path);
        }
    }
}

fn distinct(in_path: &Path, out_path: &Path) -> Result<(), FileCryptoError> {
    if in_path == out_path {
        return Err(FileCryptoError::Io {
            operation: "open the output".into(),
            reason: "the input and the output are the same file".into(),
        });
    }
    Ok(())
}

fn open_input(path: &Path) -> Result<(File, u64), FileCryptoError> {
    let file = File::open(path).map_err(io_err("open the input"))?;
    let len = file
        .metadata()
        .map_err(io_err("read the input's size"))?
        .len();
    Ok((file, len))
}

fn fresh_prefix() -> Result<[u8; NONCE_PREFIX_BYTES], FileCryptoError> {
    rng::require_healthy()?;
    Ok(rng::random_array::<NONCE_PREFIX_BYTES>()?)
}

fn prefix_of(nonce_prefix: &[u8]) -> Result<[u8; NONCE_PREFIX_BYTES], FileCryptoError> {
    if nonce_prefix.len() != NONCE_PREFIX_BYTES {
        return Err(FileCryptoError::Internal {
            reason: format!(
                "a nonce prefix is {NONCE_PREFIX_BYTES} bytes, got {}",
                nonce_prefix.len()
            ),
        });
    }
    let mut p = [0u8; NONCE_PREFIX_BYTES];
    p.copy_from_slice(nonce_prefix);
    Ok(p)
}

fn into_file(out: io::BufWriter<File>, what: &str) -> Result<File, FileCryptoError> {
    out.into_inner().map_err(|e| io_err(what)(e.into_error()))
}

/// A sealed output: its part file, written behind the frame's head.
fn framed_output(
    out_path: &Path,
    frame: &Option<FileFrame>,
) -> Result<(PartFile, io::BufWriter<File>), FileCryptoError> {
    let (part, file) = PartFile::create(out_path)?;
    let mut out = io::BufWriter::new(file);
    if let Some(f) = frame {
        out.write_all(&f.head).map_err(io_err("write the frame"))?;
    }
    Ok((part, out))
}

/// Close a sealed output: the frame's tail, then into place.
fn commit_framed(
    part: PartFile,
    mut out: io::BufWriter<File>,
    frame: &Option<FileFrame>,
) -> Result<(), FileCryptoError> {
    if let Some(f) = frame {
        out.write_all(&f.tail).map_err(io_err("write the frame"))?;
    }
    part.commit(into_file(out, "flush the sealed file")?)
}

fn encrypt_file_blocking(
    in_path: &Path,
    out_path: &Path,
    key: &[u8; KEY_BYTES],
    suite: u8,
    prefix: [u8; NONCE_PREFIX_BYTES],
    frame: Option<FileFrame>,
) -> Result<SealedFile, FileCryptoError> {
    distinct(in_path, out_path)?;
    let (mut src, plain_bytes) = open_input(in_path)?;
    let layout = Layout::of_plain(plain_bytes)?;
    let keys = new_header(key, suite, &prefix)?;
    let (part, out) = framed_output(out_path, &frame)?;
    let mut sealer = Sealer::new(out, keys, layout)?;
    let plain_sha256 = seal_stream(&mut src, &mut sealer, plain_bytes)?;
    let (out, header, sealed_bytes) = sealer.finish()?;
    commit_framed(part, out, &frame)?;
    Ok(SealedFile {
        header,
        plain_bytes,
        sealed_bytes,
        plain_sha256,
    })
}

/// Writes opened chunks to a file; the padding and the length are cut off once
/// the opener has named the true length (`set_len`), before the file is moved
/// into place.
struct FileSink(io::BufWriter<File>);

impl ChunkSink for FileSink {
    fn chunk(&mut self, stream: &[u8], _last: bool) -> Result<(), FileCryptoError> {
        self.0
            .write_all(stream)
            .map_err(io_err("write the plaintext"))
    }
}

fn decrypt_file_blocking(
    in_path: &Path,
    out_path: &Path,
    key: &[u8; KEY_BYTES],
    suite: u8,
) -> Result<OpenedFile, FileCryptoError> {
    distinct(in_path, out_path)?;
    let (mut src, total) = open_input(in_path)?;
    let (part, file) = PartFile::create(out_path)?;
    let mut sink = FileSink(io::BufWriter::new(file));
    let opened = open_all(&mut src, total, key, suite, &mut sink)?;
    let file = into_file(sink.0, "flush the plaintext")?;
    file.set_len(opened.plain_bytes)
        .map_err(io_err("cut the padding off the plaintext"))?;
    part.commit(file)?;
    Ok(opened)
}

/// Opens into a sealer of the same layout: the padded stream passes as it is
/// (the same plaintext, padding and length), so the new object is canonical
/// for the length the source carried, and the plaintext exists one chunk at a
/// time, in memory, never on disk.
struct ResealSink {
    sealer: Sealer<io::BufWriter<File>>,
}

impl ChunkSink for ResealSink {
    fn chunk(&mut self, stream: &[u8], last: bool) -> Result<(), FileCryptoError> {
        self.sealer.chunk(stream, last)
    }
}

fn reencrypt_file_blocking(
    in_path: &Path,
    out_path: &Path,
    open_key: &[u8; KEY_BYTES],
    seal_key: &[u8; KEY_BYTES],
    suite: u8,
    frame: Option<FileFrame>,
) -> Result<SealedFile, FileCryptoError> {
    distinct(in_path, out_path)?;
    let prefix = fresh_prefix()?;
    let (mut src, total) = open_input(in_path)?;
    // The source's header is judged before the new one is written; its layout
    // is the object's size, which the opener refuses (`Malformed`) when no
    // padded stream has it.
    let source = read_header(&mut src, open_key, suite)?;
    let layout = Layout::of_sealed(total).ok_or(FileCryptoError::Malformed {
        sealed_bytes: total,
    })?;
    let keys = new_header(seal_key, suite, &prefix)?;
    let (part, out) = framed_output(out_path, &frame)?;
    let mut sink = ResealSink {
        sealer: Sealer::new(out, keys, layout)?,
    };
    let opened = open_stream(&mut src, total, open_key, source, &mut sink)?;
    let (out, header, sealed_bytes) = sink.sealer.finish()?;
    commit_framed(part, out, &frame)?;
    Ok(SealedFile {
        header,
        plain_bytes: opened.plain_bytes,
        sealed_bytes,
        plain_sha256: opened.plain_sha256,
    })
}

async fn on_worker<T, F>(work: F) -> Result<T, FileCryptoError>
where
    T: Send + 'static,
    F: FnOnce() -> Result<T, FileCryptoError> + Send + 'static,
{
    run_blocking(move || Ok(work())).await?
}

// --- the surface ---------------------------------------------------------------

fn join_files_blocking(parts: &[PathBuf], out_path: &Path) -> Result<u64, FileCryptoError> {
    for part in parts {
        distinct(part, out_path)?;
    }
    let (out_part, file) = PartFile::create(out_path)?;
    let mut out = io::BufWriter::new(file);
    let mut total = 0u64;
    for part in parts {
        let mut src = File::open(part).map_err(io_err("open a part"))?;
        total += io::copy(&mut src, &mut out).map_err(io_err("copy a part"))?;
    }
    out_part.commit(into_file(out, "flush the joined file")?)?;
    Ok(total)
}

/// Join the files at `parts`, in order, into `out_path`, on a worker thread:
/// the ranges of a stored object downloaded one by one (the relay
/// carries at most 64 MiB a stream) become the one sealed file the core then
/// opens. Nothing is read or judged here: the stream's own authentication, when
/// it is opened, is what proves the ranges are the object. The bytes never cross
/// the bridge; `out_path` appears only whole. The joined length.
#[uniffi::export]
pub async fn join_files(parts: Vec<String>, out_path: String) -> Result<u64, FileCryptoError> {
    on_worker(move || {
        let parts: Vec<PathBuf> = parts.into_iter().map(PathBuf::from).collect();
        join_files_blocking(&parts, Path::new(&out_path))
    })
    .await
}

/// Seal the file at `in_path` into `out_path` under `key` (32 bytes), a fresh
/// nonce prefix from the platform CSPRNG, behind the health gate; inside
/// `frame` when one is given. On a worker thread; the plaintext never crosses
/// the bridge.
#[uniffi::export]
pub async fn encrypt_file(
    in_path: String,
    out_path: String,
    key: Vec<u8>,
    suite: u8,
    frame: Option<FileFrame>,
) -> Result<SealedFile, FileCryptoError> {
    let key = key_of(&Zeroizing::new(key))?;
    on_worker(move || {
        let prefix = fresh_prefix()?;
        encrypt_file_blocking(
            Path::new(&in_path),
            Path::new(&out_path),
            &key,
            suite,
            prefix,
            frame,
        )
    })
    .await
}

/// Known-answer tests only: the nonce prefix is supplied.
#[uniffi::export]
pub async fn encrypt_file_derand(
    in_path: String,
    out_path: String,
    key: Vec<u8>,
    suite: u8,
    nonce_prefix: Vec<u8>,
) -> Result<SealedFile, FileCryptoError> {
    let key = key_of(&Zeroizing::new(key))?;
    let prefix = prefix_of(&nonce_prefix)?;
    on_worker(move || {
        encrypt_file_blocking(
            Path::new(&in_path),
            Path::new(&out_path),
            &key,
            suite,
            prefix,
            None,
        )
    })
    .await
}

/// Open the file at `in_path` into `out_path`. Refuses before touching a chunk
/// when the header is not this format's, names no or another suite than
/// `suite`, or does not authenticate under `key`; refuses a body that does not
/// open with the variant that says how. On a refusal `out_path` is untouched.
#[uniffi::export]
pub async fn decrypt_file(
    in_path: String,
    out_path: String,
    key: Vec<u8>,
    suite: u8,
) -> Result<OpenedFile, FileCryptoError> {
    let key = key_of(&Zeroizing::new(key))?;
    on_worker(move || decrypt_file_blocking(Path::new(&in_path), Path::new(&out_path), &key, suite))
        .await
}

/// Open the file at `in_path` under `open_key` and seal it into `out_path` under
/// `seal_key` (inside `frame` when one is given), chunk by chunk: a received
/// attachment becomes media at rest, and a recorded memo an upload, without its
/// plaintext ever being written.
#[uniffi::export]
pub async fn reencrypt_file(
    in_path: String,
    out_path: String,
    open_key: Vec<u8>,
    seal_key: Vec<u8>,
    suite: u8,
    frame: Option<FileFrame>,
) -> Result<SealedFile, FileCryptoError> {
    let open_key = key_of(&Zeroizing::new(open_key))?;
    let seal_key = key_of(&Zeroizing::new(seal_key))?;
    on_worker(move || {
        reencrypt_file_blocking(
            Path::new(&in_path),
            Path::new(&out_path),
            &open_key,
            &seal_key,
            suite,
            frame,
        )
    })
    .await
}

fn encrypt_bytes_with(
    key: &[u8; KEY_BYTES],
    suite: u8,
    prefix: [u8; NONCE_PREFIX_BYTES],
    plaintext: &[u8],
) -> Result<Vec<u8>, FileCryptoError> {
    let layout = Layout::of_plain(plaintext.len() as u64)?;
    let keys = new_header(key, suite, &prefix)?;
    let out = Vec::with_capacity(layout.sealed_bytes() as usize);
    let mut sealer = Sealer::new(out, keys, layout)?;
    seal_stream(
        &mut Cursor::new(plaintext),
        &mut sealer,
        plaintext.len() as u64,
    )?;
    Ok(sealer.finish()?.0)
}

/// The file format for bytes already in memory (a rendered thumbnail, a fetched
/// avatar). A large file goes through `encrypt_file`.
#[uniffi::export]
pub fn encrypt_bytes(
    key: Vec<u8>,
    suite: u8,
    plaintext: Vec<u8>,
) -> Result<Vec<u8>, FileCryptoError> {
    let key = key_of(&Zeroizing::new(key))?;
    let plaintext = Zeroizing::new(plaintext);
    encrypt_bytes_with(&key, suite, fresh_prefix()?, &plaintext)
}

/// Known-answer tests only: the nonce prefix is supplied.
#[uniffi::export]
pub fn encrypt_bytes_derand(
    key: Vec<u8>,
    suite: u8,
    nonce_prefix: Vec<u8>,
    plaintext: Vec<u8>,
) -> Result<Vec<u8>, FileCryptoError> {
    let key = key_of(&Zeroizing::new(key))?;
    let plaintext = Zeroizing::new(plaintext);
    encrypt_bytes_with(&key, suite, prefix_of(&nonce_prefix)?, &plaintext)
}

/// Collects opened chunks in memory.
struct MemorySink(Zeroizing<Vec<u8>>);

impl ChunkSink for MemorySink {
    fn chunk(&mut self, stream: &[u8], _last: bool) -> Result<(), FileCryptoError> {
        self.0.extend_from_slice(stream);
        Ok(())
    }
}

/// `decrypt_file` for a sealed file already in memory.
#[uniffi::export]
pub fn decrypt_bytes(key: Vec<u8>, suite: u8, sealed: Vec<u8>) -> Result<Vec<u8>, FileCryptoError> {
    let key = key_of(&Zeroizing::new(key))?;
    let total = sealed.len() as u64;
    let mut sink = MemorySink(Zeroizing::new(Vec::new()));
    let opened = open_all(&mut Cursor::new(&sealed[..]), total, &key, suite, &mut sink)?;
    // The padding and the length are cut off; what is left is the plaintext.
    sink.0.truncate(opened.plain_bytes as usize);
    Ok(std::mem::take(&mut *sink.0))
}

#[cfg(test)]
mod tests {
    use super::*;

    const KEY: [u8; 32] = [7; 32];
    const PREFIX: [u8; NONCE_PREFIX_BYTES] = [9; NONCE_PREFIX_BYTES];

    fn seal(plain: &[u8]) -> Vec<u8> {
        encrypt_bytes_with(&KEY, 1, PREFIX, plain).unwrap()
    }

    fn open(sealed: &[u8]) -> Result<Vec<u8>, FileCryptoError> {
        decrypt_bytes(KEY.to_vec(), 1, sealed.to_vec())
    }

    #[test]
    fn the_sizes_are_read_from_the_crates() {
        assert_eq!(TAG_BYTES, 16);
        assert_eq!(NONCE_PREFIX_BYTES, 19);
        assert_eq!(FILE_HEADER_BYTES, 65);
    }

    #[test]
    fn the_sealed_size_is_a_function_of_the_padded_size() {
        for len in [0usize, 1, 65527, 65528, 65529, 3 * 65536, 3 * 65536 + 5] {
            let plain = vec![3u8; len];
            let sealed = seal(&plain);
            assert_eq!(sealed.len() as u64, sealed_file_size(len as u64), "{len}");
            let layout = Layout::of_sealed(sealed.len() as u64).unwrap();
            assert_eq!(layout.padded, padme(len as u64 + LENGTH_BYTES), "{len}");
            assert_eq!(open(&sealed).unwrap(), plain, "{len}");
        }
    }

    #[test]
    fn the_last_chunk_always_holds_the_length() {
        // P mod 65536 is 0 or at least 2048 for every P ≥ 65536 a seal builds.
        let mut len = 0u64;
        while len < 1 << 33 {
            let layout = Layout::of_plain(len).unwrap();
            let last = layout.chunk_bytes(layout.chunks - 1) as u64;
            assert!(last >= LENGTH_BYTES, "{len}");
            if layout.padded >= FILE_CHUNK_BYTES as u64 {
                assert!(last >= 2048, "{len}");
            }
            assert_eq!(
                Layout::of_sealed(layout.sealed_bytes()).unwrap().padded,
                layout.padded
            );
            len = len * 5 / 4 + 7;
        }
    }

    #[test]
    fn joined_ranges_are_the_object_and_open() {
        let dir = std::env::temp_dir().join(format!("anchat-join-{}", std::process::id()));
        fs::create_dir_all(&dir).unwrap();
        let plain = vec![5u8; 3 * FILE_CHUNK_BYTES + 77];
        let sealed = seal(&plain);
        let mut parts = Vec::new();
        for (i, piece) in sealed.chunks(100_000).enumerate() {
            let p = dir.join(format!("{i}.part"));
            fs::write(&p, piece).unwrap();
            parts.push(p);
        }
        let out = dir.join("whole.bin");
        assert_eq!(
            join_files_blocking(&parts, &out).unwrap(),
            sealed.len() as u64
        );
        assert_eq!(open(&fs::read(&out).unwrap()).unwrap(), plain);
        fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn a_size_no_padded_stream_has_is_malformed() {
        let mut sealed = seal(b"hello");
        sealed.push(0);
        assert!(matches!(
            open(&sealed),
            Err(FileCryptoError::Malformed { .. })
        ));
    }

    #[test]
    fn a_refused_open_never_replaces_its_target_nor_leaves_a_part() {
        let dir = std::env::temp_dir().join(format!("anchat-stream-{}", std::process::id()));
        fs::create_dir_all(&dir).unwrap();
        let sealed = dir.join("in.bin");
        let target = dir.join("out.bin");
        let mut bytes = seal(&vec![1u8; 3 * FILE_CHUNK_BYTES]);
        let at = bytes.len() - 3;
        bytes[at] ^= 1;
        fs::write(&sealed, &bytes).unwrap();
        fs::write(&target, b"before").unwrap();
        let err = decrypt_file_blocking(&sealed, &target, &KEY, 1).unwrap_err();
        assert!(
            // 3 · 64 KiB of plaintext and its length are four chunks (padded).
            matches!(err, FileCryptoError::ChunkTampered { index: 3 }),
            "{err:?}"
        );
        assert_eq!(fs::read(&target).unwrap(), b"before");
        let parts = fs::read_dir(&dir)
            .unwrap()
            .filter_map(|e| e.ok())
            .filter(|e| e.file_name().to_string_lossy().ends_with(".part"))
            .count();
        assert_eq!(parts, 0, "no partial plaintext stays behind");
        fs::remove_dir_all(&dir).unwrap();
    }
}
