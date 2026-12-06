// The no-pair-at-rest harness: test-only, never in a function's
// build. github.com/ncruces/go-sqlite3 is pinned EXACTLY (supply-chain check of
// 09/11): MIT, maintained by Nuno Cruces since 2023, v0.32.0 released
// 2026-03-13 (over 30 days), not retracted; it runs SQLite on wazero v1.11.0,
// the version scripts/wasm-smoke already pins. Later releases (v0.33.0, and
// v0.35.4 onward) need Go 1.25/1.26 — not this toolchain. go.sum holds the hashes.
module anchat/wasm-db-harness

go 1.27

require (
	github.com/ncruces/go-sqlite3 v0.32.0
	github.com/tetratelabs/wazero v1.11.0
)

require (
	github.com/ncruces/julianday v1.0.0 // indirect
	golang.org/x/sys v0.41.0 // indirect
)
