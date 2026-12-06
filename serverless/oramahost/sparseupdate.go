package oramahost

import "strings"

// SparseUpdate — an update that writes only the columns a request names, as
// ONE statement whatever it names.
type SparseUpdate struct {
	// Set is the SET list: every column of the list, written its new value
	// where the request names it and kept where it does not.
	Set string
	// Args are Set's arguments: per column, in order, whether it changes and
	// its new value.
	Args []interface{}
	// Changed holds what the request names among the columns — what the
	// update writes. A key outside the columns is not in it.
	Changed map[string]interface{}
	// Names are Changed's columns in the list's order: the fields a write
	// decides (Decide), the same on every run.
	Names []string
}

// SparseSet builds the SET list of an update over a fixed list of columns
// (`c = CASE WHEN ? THEN ? ELSE c END` for each). Its text depends on the list
// alone, never on the request, so the server SQL lint reads it from the source
// and checks every column against the schema: a SET list
// assembled from the request's own keys exists only at run time, and nothing
// checked it before it ran.
func SparseSet(columns []string, changes map[string]interface{}) SparseUpdate {
	parts := make([]string, 0, len(columns))
	args := make([]interface{}, 0, len(columns)*2)
	changed := make(map[string]interface{}, len(changes))
	var names []string
	for _, c := range columns {
		parts = append(parts, c+" = CASE WHEN ? THEN ? ELSE "+c+" END")
		if v, ok := changes[c]; ok {
			args = append(args, 1, v)
			changed[c] = v
			names = append(names, c)
		} else {
			args = append(args, 0, nil)
		}
	}
	return SparseUpdate{Set: strings.Join(parts, ", "), Args: args, Changed: changed, Names: names}
}
