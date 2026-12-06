//go:build !wasip1

package oramahost

// OtherTestSuite is a second suite OF EVERY OBJECT for the tests that prove a
// suite is BOUND. Suite 2 is real and a session suite: on the objects
// these tests swap it into, it is refused by name (wrong_scope) before any
// signature is read, which would prove the refusal and not the binding. So the
// test suite is 255, a byte no registered suite takes (tests/helpers/otherSuite.ts
// is the TS twin).
const OtherTestSuite = 255

// RegisterOtherTestSuite makes OtherTestSuite known, as a suite of every object;
// the returned func forgets it again. Tests call it as
// `defer RegisterOtherTestSuite()()`.
func RegisterOtherTestSuite() func() {
	knownSuites[OtherTestSuite] = ScopeEveryObject
	return func() { delete(knownSuites, OtherTestSuite) }
}
