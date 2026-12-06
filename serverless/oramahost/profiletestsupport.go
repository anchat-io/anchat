//go:build !wasip1

package oramahost

import (
	"encoding/base64"
	"encoding/binary"
)

// FakeProfileBlob frames a format-2 `full` blob signed (in name only) by `signer` under
// `rosterVersion`, base64 — what the profile reads serve. The gateway never checks a profile's
// signature, so the header is all a server-side test needs (ProfileSignerEvidence reads it).
func FakeProfileBlob(signer string, rosterVersion uint64) string {
	out := []byte{ProfileFormat, byte(ProfileSuiteCurrent), ProfileTierFull}
	out = binary.BigEndian.AppendUint32(out, 1)
	out = binary.BigEndian.AppendUint64(out, 1)
	out = binary.BigEndian.AppendUint64(out, rosterVersion)
	out = binary.BigEndian.AppendUint16(out, uint16(len(signer)))
	out = append(out, signer...)
	out = append(out, make([]byte, profileNonceBytes+profileCtBytes+profileSigBytes)...)
	return base64.StdEncoding.EncodeToString(out)
}
