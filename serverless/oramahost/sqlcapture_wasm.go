//go:build wasip1

package oramahost

// noteSQL records a statement for the server SQL lint under `go test` only
// (sqlcapture_host.go). In the build that ships it does nothing.
func noteSQL(string) {}
