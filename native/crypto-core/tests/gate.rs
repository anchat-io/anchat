//! The RNG gate, in a process of its own: integration tests are separate
//! binaries, so nothing here has run the boot-time check before this starts.

use anchat_crypto_core as core;

#[test]
fn every_keygen_is_closed_until_the_boot_check_has_passed() {
    assert!(matches!(core::x25519_generate(), Err(core::CoreError::RngNotChecked)));
    assert!(matches!(core::ed25519_generate_seed(), Err(core::CoreError::RngNotChecked)));
    assert!(matches!(core::random_bytes(8), Err(core::CoreError::RngNotChecked)));
    assert!(matches!(core::rng_require_healthy(), Err(core::CoreError::RngNotChecked)));
    assert!(matches!(
        core::local_blob_seal(vec![0; 32], 1, vec![1]),
        Err(core::CoreError::RngNotChecked)
    ));
    assert!(matches!(
        core::mlkem768_encapsulate(core::mlkem768_keygen(vec![1; 64]).unwrap().public_key),
        Err(core::CoreError::RngNotChecked)
    ));

    // The intro token's blind is key material too: drawn behind the gate.
    let input = core::intro_token_input(202611, vec![0; 32]).unwrap();
    assert!(matches!(core::voprf_blind(input.clone()), Err(core::CoreError::RngNotChecked)));

    core::rng_health_check().unwrap();
    core::rng_health_check().unwrap();
    core::rng_require_healthy().unwrap();
    assert_eq!(core::random_bytes(8).unwrap().len(), 8);
    core::x25519_generate().unwrap();
    assert!(core::voprf_blind(input).is_ok());
}
