//! The Swift side of the crypto core's uniffi surface, for the iOS notification
//! extension (the app itself reaches the core through the JSI turbo-module, which
//! `uniffi-bindgen-react-native` generates). `scripts/crypto-core-build.mjs swift`
//! runs this on the built iOS library.

fn main() {
    uniffi::uniffi_bindgen_swift()
}
