package oramahost

import "encoding/base64"

// WHAT THE SERVER CHECKS OF A DEPOSIT, AND NOTHING MORE.
//
// A deposit is `header ‖ box`, sealed to the recipient device's delivery key:
// the server can open none and must not try. It checks the three things a
// sealed blob states in the clear, each refused by name:
//
//  1. the size is a whole number of classes, 1 to WireDepositMaxClasses of
//     them (DEPOSIT_MALFORMED `size`): every deposit a build writes is k
//     classes, so any other size is no deposit of ours — and a size the class
//     rule did not produce would be a channel beside it;
//  2. the wire version byte is 2 (DEPOSIT_MALFORMED `version`);
//  3. the suite byte names a suite this build knows (RequireKnownSuite: a
//     deposit with suite 0 names none, `no_suite`; an unknown one is
//     `unsupported_suite`), answered as every suite fact is (AckSuiteRefusal).
//
// The sizes are wire facts (A, wireSizes.json → wiresizes_gen.go); this file
// names none of its own.

// DepositWireVersion is the version byte of the deposit wire.
const DepositWireVersion = 2

// The reasons of a DEPOSIT_MALFORMED.
const (
	ReasonDepositSize    = "size"
	ReasonDepositVersion = "version"
)

// CheckDepositFraming judges a deposit's framing. code is "" when it holds,
// with k the number of classes; otherwise code and reason name the refusal
// (DEPOSIT_MALFORMED size/version, or VALIDATION_FAILED no_suite /
// unsupported_suite: the suite reasons AckSuiteRefusal answers with).
func CheckDepositFraming(blob []byte) (k int, code, reason string) {
	if len(blob) == 0 || len(blob)%DepositClassBytes != 0 {
		return 0, "DEPOSIT_MALFORMED", ReasonDepositSize
	}
	k = len(blob) / DepositClassBytes
	if k < 1 || k > WireDepositMaxClasses {
		return 0, "DEPOSIT_MALFORMED", ReasonDepositSize
	}
	if blob[0] != DepositWireVersion {
		return 0, "DEPOSIT_MALFORMED", ReasonDepositVersion
	}
	if err := RequireKnownSuite(int64(blob[1]), "deposit"); err != nil {
		return 0, "VALIDATION_FAILED", AsSuiteError(err).Reason
	}
	return k, "", ""
}

// AckUnlessDepositFramed decodes a deposit sent as standard base64 and judges
// its framing (CheckDepositFraming). On a refusal it has answered, by name,
// and reports false. The text is bounded before it is decoded: a blob past
// DepositMaxBase64 is no deposit, and is never decoded to find out.
func AckUnlessDepositFramed(blob64 string) (blob []byte, k int, ok bool) {
	if len(blob64) == 0 || len(blob64) > DepositMaxBase64 {
		AckReason("DEPOSIT_MALFORMED", ReasonDepositSize, false, nil)
		return nil, 0, false
	}
	blob, err := base64.StdEncoding.Strict().DecodeString(blob64)
	if err != nil {
		AckReason("VALIDATION_FAILED", "blob_encoding", false, nil)
		return nil, 0, false
	}
	k, code, reason := CheckDepositFraming(blob)
	switch code {
	case "":
		return blob, k, true
	case "VALIDATION_FAILED":
		AckSuiteRefusal(RequireKnownSuite(int64(blob[1]), "deposit"))
	default:
		AckReason(code, reason, false, nil)
	}
	return nil, 0, false
}
