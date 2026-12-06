//! A file is sealed under a fresh nonce prefix only once the boot-time RNG check
//! has passed: in a process of its own, as `gate.rs`, so nothing here
//! has run the check before this starts.

use anchat_crypto_core as core;

#[test]
fn no_file_is_sealed_before_the_boot_check() {
    assert!(matches!(
        core::encrypt_bytes(vec![0; 32], 1, vec![1]),
        Err(core::FileCryptoError::RngNotChecked)
    ));
    // The known-answer door draws nothing and stays open.
    core::encrypt_bytes_derand(vec![0; 32], 1, vec![0; 19], vec![1]).unwrap();
    core::rng_health_check().unwrap();
    core::encrypt_bytes(vec![0; 32], 1, vec![1]).unwrap();
}
