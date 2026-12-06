package oramahost

// ValidCID: `s` is shaped as a content id the storage network hands out —
// CIDv0 (`Qm` and 44 base58 characters), or CIDv1 in base32 (`b…`, lowercase)
// or base16 (`f…`) — and nothing else: no separator, no query, no path. A cid
// a client names is pasted into the storage URL an unpin calls, and written
// into rows an unpin reads; one of any other shape is never a file AnChat
// pinned. The shapes the client recognises
// too (src/ui/UserAvatar).
func ValidCID(s string) bool {
	const maxLen = 128
	if len(s) > maxLen {
		return false
	}
	switch {
	case len(s) == 46 && s[0] == 'Q' && s[1] == 'm':
		return allIn(s[2:], isBase58)
	case len(s) >= 59 && s[0] == 'b':
		return allIn(s[1:], isBase32Lower)
	case len(s) >= 51 && s[0] == 'f':
		return allIn(s[1:], isHexLower)
	}
	return false
}

func allIn(s string, ok func(byte) bool) bool {
	for i := 0; i < len(s); i++ {
		if !ok(s[i]) {
			return false
		}
	}
	return true
}

// isBase58: the bitcoin alphabet — no 0, O, I or l.
func isBase58(c byte) bool {
	switch {
	case c >= '1' && c <= '9':
		return true
	case c >= 'A' && c <= 'Z':
		return c != 'I' && c != 'O'
	case c >= 'a' && c <= 'z':
		return c != 'l'
	}
	return false
}

func isBase32Lower(c byte) bool { return (c >= 'a' && c <= 'z') || (c >= '2' && c <= '7') }

func isHexLower(c byte) bool { return (c >= '0' && c <= '9') || (c >= 'a' && c <= 'f') }
