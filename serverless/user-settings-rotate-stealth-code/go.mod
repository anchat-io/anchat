module anchat/serverless/user-settings-rotate-stealth-code

go 1.27

require anchat/serverless/oramahost v0.0.0

require anchat/serverless/introvoprf v0.0.0

require (
	filippo.io/edwards25519 v1.2.0 // indirect
	github.com/gtank/ristretto255 v0.2.0 // indirect
)

replace anchat/serverless/oramahost => ../oramahost

replace anchat/serverless/introvoprf => ../introvoprf
