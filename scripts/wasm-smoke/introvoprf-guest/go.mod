// The TinyGo guest of scripts/introvoprf-wasm-smoke.mjs: serverless/introvoprf
// built as a function is built. Its own module so neither the package (whose
// module the SQL lint reads) nor the wazero runner carries it.
module anchat/introvoprf-guest

go 1.27

require anchat/serverless/introvoprf v0.0.0

require (
	filippo.io/edwards25519 v1.2.0 // indirect
	github.com/gtank/ristretto255 v0.2.0 // indirect
)

replace anchat/serverless/introvoprf => ../../../serverless/introvoprf
