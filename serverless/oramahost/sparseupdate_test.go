//go:build !wasip1

package oramahost

import (
	"reflect"
	"testing"
)

// The text depends on the columns alone; the arguments carry the request.
func TestSparseSet(t *testing.T) {
	cols := []string{"name", "bio", "theme"}
	a := SparseSet(cols, map[string]interface{}{"bio": "hi", "theme": nil, "is_admin": 1})
	b := SparseSet(cols, map[string]interface{}{"name": "x"})

	const set = "name = CASE WHEN ? THEN ? ELSE name END, bio = CASE WHEN ? THEN ? ELSE bio END, " +
		"theme = CASE WHEN ? THEN ? ELSE theme END"
	if a.Set != set || b.Set != set {
		t.Fatalf("set %q / %q", a.Set, b.Set)
	}
	// An explicit null is a change; a key outside the columns is not.
	if want := []interface{}{0, nil, 1, "hi", 1, nil}; !reflect.DeepEqual(a.Args, want) {
		t.Fatalf("args %v, want %v", a.Args, want)
	}
	if want := map[string]interface{}{"bio": "hi", "theme": nil}; !reflect.DeepEqual(a.Changed, want) {
		t.Fatalf("changed %v, want %v", a.Changed, want)
	}
	if len(SparseSet(cols, map[string]interface{}{"is_admin": 1}).Changed) != 0 {
		t.Fatal("a key outside the columns counted as a change")
	}
}
