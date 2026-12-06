package oramahost

// StrictFlag reads an on/off value a client sends for an INTEGER flag column:
// JSON true or false, or the numbers 1 or 0, and nothing else. It returns the value as the column stores it, 1 or 0.
//
// A string is not a flag. The tier gates judged "is this turning a paid flag
// on" with their own reading ("1" and "true" only) while SQLite's INTEGER
// affinity stored any numeric text as its number: "01" or "1.0" read as "off"
// at the gate and was stored as 1, and every reader that tests `= 1` saw the
// paid feature on. The value a gate judges must be the value the row keeps, so
// it is parsed once, here, and the parsed value is both judged and written.
func StrictFlag(v interface{}) (int64, bool) {
	switch t := v.(type) {
	case bool:
		if t {
			return 1, true
		}
		return 0, true
	case float64:
		if t == 1 {
			return 1, true
		}
		if t == 0 {
			return 0, true
		}
	}
	return 0, false
}
