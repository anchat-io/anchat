package oramahost

// No reserved name is written in the code: an
// open-source repo would publish the list and hand it to every fork. A namespace's reserved names are its `held_names` alone, loaded by its
// operator (reserved-name-admin); a new namespace reserves nothing until then.
// The judge and the claim are reservednames.go.

// IsValidSlug enforces the SAME contract as the client validateSlug/SLUG_REGEX
// (src/shared/slug.ts): `^[a-z0-9](-?[a-z0-9])*$`, length 3-30, lowercase only,
// single non-leading/non-trailing hyphens. The SERVER must validate this itself
// (never trust the client) so the value it reserved-checks, stores, and looks
// up is always the same canonical form — closes case/whitespace/zero-width
// smuggling of reserved names. Validates, does NOT transform:
// a non-canonical slug is REJECTED, exactly like the client.
func IsValidSlug(slug string) bool {
	n := len(slug)
	if n < 3 || n > 30 {
		return false
	}
	prevHyphen := false
	for i := 0; i < n; i++ {
		c := slug[i]
		if c == '-' {
			if i == 0 || prevHyphen { // no leading + no "--"
				return false
			}
			prevHyphen = true
			continue
		}
		if !((c >= 'a' && c <= 'z') || (c >= '0' && c <= '9')) {
			return false // only lowercase a-z0-9 (rejects uppercase / unicode / dots)
		}
		prevHyphen = false
	}
	return !prevHyphen // no trailing hyphen
}
