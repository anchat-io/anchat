//go:build !wasip1

package oramahost

// NameReservationSQL's answers, for the tests of the functions that judge a
// name: free, held by the operator, granted to the caller
// (a one-time grant of a held name).
const (
	NameFreeRows    = `[{"held":0,"takedown":0,"patterned":0,"granted":0,"standing":0}]`
	NameHeldRows    = `[{"held":1,"takedown":0,"patterned":0,"granted":0,"standing":0}]`
	NameGrantedRows = `[{"held":1,"takedown":0,"patterned":0,"granted":1,"standing":0}]`
)
