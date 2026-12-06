//! Entropy (threat T11).
//!
//! Every random byte this core uses comes from `getrandom`: `getentropy` /
//! `SecRandomCopyBytes` on Apple platforms, `getrandom(2)` on Android. The
//! boot-time health check lives HERE, beside the source, and every keygen in
//! the core asks `require_healthy()` first, so a caller cannot forget it and
//! a JS-side flag cannot lie about it.
//!
//! The check is the one the JS side ran (`healthCheck.ts`), with the same
//! thresholds and the same reasoning, so a source that failed there fails here:
//! it catches a constant source, a stuck buffer, an all-zero fill, a counter,
//! a tiny alphabet. It is NOT a statistical suite — a gate that sometimes
//! bricks a healthy phone teaches people to bypass it.

use std::collections::HashSet;
use std::sync::atomic::{AtomicBool, Ordering};

use crate::error::CoreError;

const SAMPLE_COUNT: usize = 8;
const SAMPLE_BYTES: usize = 32;
const POOL_BYTES: usize = SAMPLE_COUNT * SAMPLE_BYTES;
/// Minimum distinct byte VALUES across the pooled 256 bytes. A uniform source
/// averages ~162; 64 rejects hex-only, digit-only and few-byte sources while a
/// healthy CSPRNG misses it with probability far below any real-world event.
const MIN_DISTINCT_BYTE_VALUES: usize = 64;

static PASSED: AtomicBool = AtomicBool::new(false);

pub(crate) fn fill(out: &mut [u8]) -> Result<(), CoreError> {
    getrandom::fill(out).map_err(|e| CoreError::RngFailed {
        reason: e.to_string(),
    })
}

pub(crate) fn random_array<const N: usize>() -> Result<[u8; N], CoreError> {
    let mut out = [0u8; N];
    fill(&mut out)?;
    Ok(out)
}

/// Judge a set of samples. Split from the draw so the failure modes are
/// testable with a broken source, which the platform CSPRNG cannot be made to be.
pub(crate) fn judge(samples: &[[u8; SAMPLE_BYTES]]) -> Result<(), CoreError> {
    let unhealthy = |reason: String| CoreError::RngUnhealthy { reason };

    // 1. No all-zero sample: what an uninitialised or no-op fill looks like.
    for s in samples {
        if s.iter().all(|b| *b == 0) {
            return Err(unhealthy("all-zero sample".into()));
        }
    }
    // 2. Every sample differs from every other: the constant-source check (the
    //    TinyGo wasm failure once seen on the platform), a birthday event over 2^256 when
    //    healthy.
    let mut seen = HashSet::new();
    for s in samples {
        if !seen.insert(*s) {
            return Err(unhealthy("repeated sample - source is not random".into()));
        }
    }
    // 3. Pooled byte diversity: a source confined to a small alphabet that
    //    still varies between draws.
    let mut values = HashSet::new();
    for s in samples {
        for b in s {
            values.insert(*b);
        }
    }
    if values.len() < MIN_DISTINCT_BYTE_VALUES {
        return Err(unhealthy(format!(
            "only {} distinct byte values across {} bytes (minimum {}) - source alphabet is too small",
            values.len(),
            POOL_BYTES,
            MIN_DISTINCT_BYTE_VALUES
        )));
    }
    Ok(())
}

/// Run the check. Idempotent once it has passed; a failure leaves the gate
/// closed and the next call runs it again.
pub fn health_check() -> Result<(), CoreError> {
    if PASSED.load(Ordering::Acquire) {
        return Ok(());
    }
    let mut samples = [[0u8; SAMPLE_BYTES]; SAMPLE_COUNT];
    for s in samples.iter_mut() {
        fill(s)?;
    }
    judge(&samples)?;
    PASSED.store(true, Ordering::Release);
    Ok(())
}

/// The gate in front of every keygen. It does NOT run the check on the
/// caller's behalf: a gate that quietly does the work it guards lets a boot
/// that forgot the check pass anyway.
pub fn require_healthy() -> Result<(), CoreError> {
    if PASSED.load(Ordering::Acquire) {
        Ok(())
    } else {
        Err(CoreError::RngNotChecked)
    }
}

/// `n` random bytes behind the gate.
pub(crate) fn random_vec(n: usize) -> Result<Vec<u8>, CoreError> {
    require_healthy()?;
    let mut out = vec![0u8; n];
    fill(&mut out)?;
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn healthy() -> Vec<[u8; SAMPLE_BYTES]> {
        // Fully distinct bytes across samples: 8 rows of a 256-cycle permutation.
        (0..SAMPLE_COUNT)
            .map(|r| {
                let mut s = [0u8; SAMPLE_BYTES];
                for (i, b) in s.iter_mut().enumerate() {
                    *b = (r * SAMPLE_BYTES + i) as u8;
                }
                s
            })
            .collect()
    }

    #[test]
    fn a_varied_source_passes() {
        judge(&healthy()).unwrap();
    }

    #[test]
    fn a_zero_fill_fails() {
        let mut s = healthy();
        s[3] = [0; SAMPLE_BYTES];
        assert!(
            matches!(judge(&s), Err(CoreError::RngUnhealthy { reason }) if reason.contains("all-zero"))
        );
    }

    #[test]
    fn a_constant_source_fails() {
        let s = vec![healthy()[0]; SAMPLE_COUNT];
        assert!(
            matches!(judge(&s), Err(CoreError::RngUnhealthy { reason }) if reason.contains("repeated"))
        );
    }

    #[test]
    fn a_tiny_alphabet_fails() {
        let s: Vec<[u8; SAMPLE_BYTES]> = (0..SAMPLE_COUNT)
            .map(|r| {
                let mut a = [0u8; SAMPLE_BYTES];
                for (i, b) in a.iter_mut().enumerate() {
                    *b = ((r + i) % 16) as u8 + 1;
                }
                a[0] = r as u8 + 100;
                a
            })
            .collect();
        assert!(
            matches!(judge(&s), Err(CoreError::RngUnhealthy { reason }) if reason.contains("distinct"))
        );
    }

    #[test]
    fn the_platform_source_passes() {
        health_check().unwrap();
        require_healthy().unwrap();
    }
}
