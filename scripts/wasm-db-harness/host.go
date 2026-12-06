package main

import (
	"context"
	"encoding/json"
	"fmt"
	"math"
	"strings"

	"github.com/ncruces/go-sqlite3"
	"github.com/tetratelabs/wazero/api"
)

// op is one statement of a db_transaction / db_query_batch / exec_and_publish
// envelope (oramahost DBOp).
type op struct {
	Kind string        `json:"kind"`
	SQL  string        `json:"sql"`
	Args []interface{} `json:"args"`
}

// caller is who an invocation runs as: what the gateway would attach.
type caller struct {
	wallet  string // the signed-in wallet; "" on a door socket
	session string // the session's device key (`did`); "" on a door socket
}

// host answers the "orama" imports of every function: the db_* calls on ONE
// real SQLite database (the server schema), the rest as the gateway's shape
// with nothing behind it (a publish, a push, a log are recorded).
type host struct {
	db       *sqlite3.Conn
	who      caller
	reqN     int
	cache    map[string]string
	counters map[string]uint64
	logs     []string
	pushes   int
	publish  int
	// published is what pubsub_publish was handed, in order: the harness feeds
	// the push trigger a deposit published to mailbox-push-handler as the
	// gateway would deliver it.
	published []publication
	// pushLegs is each push_send_v2 message, with the user it was sent to.
	pushLegs []pushLeg
}

type publication struct{ topic, data string }

type pushLeg struct{ user, message string }

func (h *host) bind(st *sqlite3.Stmt, args []interface{}) error {
	for i, a := range args {
		n := i + 1
		var err error
		switch v := a.(type) {
		case nil:
			err = st.BindNull(n)
		case bool:
			err = st.BindBool(n, v)
		case float64:
			if v == math.Trunc(v) && math.Abs(v) < 1<<53 {
				err = st.BindInt64(n, int64(v))
			} else {
				err = st.BindFloat(n, v)
			}
		case string:
			err = st.BindText(n, v)
		default:
			b, _ := json.Marshal(v)
			err = st.BindText(n, string(b))
		}
		if err != nil {
			return err
		}
	}
	return nil
}

// run executes one statement: its rows (a query) or the rows it changed.
func (h *host) run(sql string, args []interface{}) ([]map[string]interface{}, int64, error) {
	st, tail, err := h.db.Prepare(sql)
	if err != nil {
		return nil, 0, err
	}
	defer st.Close()
	if strings.TrimSpace(tail) != "" {
		return nil, 0, fmt.Errorf("one statement per op, found a tail: %q", tail)
	}
	if err := h.bind(st, args); err != nil {
		return nil, 0, err
	}
	rows := []map[string]interface{}{}
	for st.Step() {
		row := map[string]interface{}{}
		for c := 0; c < st.ColumnCount(); c++ {
			name := st.ColumnName(c)
			switch st.ColumnType(c) {
			case sqlite3.NULL:
				row[name] = nil
			case sqlite3.INTEGER:
				row[name] = st.ColumnInt64(c)
			case sqlite3.FLOAT:
				row[name] = st.ColumnFloat(c)
			default:
				row[name] = st.ColumnText(c)
			}
		}
		rows = append(rows, row)
	}
	if err := st.Err(); err != nil {
		return nil, 0, err
	}
	return rows, h.db.Changes(), nil
}

func errCode(err error) string {
	if strings.Contains(err.Error(), "constraint") || strings.Contains(err.Error(), "UNIQUE") {
		return "CONSTRAINT_VIOLATION"
	}
	return "SQL_ERROR"
}

// tx runs `ops` in one transaction, as the gateway's db_transaction does.
func (h *host) tx(ops []op, readOnly bool) map[string]interface{} {
	if err := h.db.Exec("BEGIN"); err != nil {
		return map[string]interface{}{"error": err.Error(), "code": "SQL_ERROR"}
	}
	results := make([]map[string]interface{}, 0, len(ops))
	for i, o := range ops {
		rows, changed, err := h.run(o.SQL, o.Args)
		if err != nil {
			_ = h.db.Exec("ROLLBACK")
			results = append(results, map[string]interface{}{"kind": o.Kind, "error": err.Error(), "code": errCode(err)})
			return map[string]interface{}{"results": results, "committed": false, "failed_index": i}
		}
		if o.Kind == "query" || readOnly {
			results = append(results, map[string]interface{}{"kind": "query", "rows": rows})
		} else {
			results = append(results, map[string]interface{}{"kind": "exec", "rows_affected": changed})
		}
	}
	if readOnly {
		_ = h.db.Exec("ROLLBACK")
		return map[string]interface{}{"results": results}
	}
	if err := h.db.Exec("COMMIT"); err != nil {
		return map[string]interface{}{"error": err.Error(), "code": "SQL_ERROR"}
	}
	return map[string]interface{}{"results": results, "committed": true}
}

func read(m api.Module, p, l uint64) string {
	b, ok := m.Memory().Read(uint32(p), uint32(l))
	if !ok {
		fatalf("guest memory read out of range")
	}
	return string(b)
}

// give writes `s` into guest memory and packs (ptr, len) the way readGuestBuffer reads it.
func give(ctx context.Context, m api.Module, s string) uint64 {
	if s == "" {
		return 0
	}
	alloc := m.ExportedFunction("orama_alloc")
	if alloc == nil {
		alloc = m.ExportedFunction("malloc")
	}
	if alloc == nil {
		fatalf("the wasm exports neither orama_alloc nor malloc")
	}
	r, err := alloc.Call(ctx, uint64(len(s)))
	if err != nil {
		fatalf("guest alloc: %v", err)
	}
	p := uint32(r[0])
	if !m.Memory().Write(p, []byte(s)) {
		fatalf("guest memory write")
	}
	return uint64(p)<<32 | uint64(len(s))
}

func asJSON(v interface{}) string {
	b, err := json.Marshal(v)
	if err != nil {
		fatalf("encode: %v", err)
	}
	return string(b)
}

func args(raw string) []interface{} {
	if raw == "" {
		return nil
	}
	var a []interface{}
	if err := json.Unmarshal([]byte(raw), &a); err != nil {
		fatalf("args are not a JSON list: %v", err)
	}
	return a
}

func ops(raw string) []op {
	var env struct {
		Ops []op `json:"ops"`
	}
	if err := json.Unmarshal([]byte(raw), &env); err != nil {
		fatalf("the ops envelope does not decode: %v", err)
	}
	return env.Ops
}

// functions is every host call this harness answers by name.
func (h *host) functions() map[string]api.GoModuleFunc {
	str := func(s func() string) api.GoModuleFunc {
		return func(ctx context.Context, m api.Module, st []uint64) { st[0] = give(ctx, m, s()) }
	}
	return map[string]api.GoModuleFunc{
		"get_caller_wallet":      str(func() string { return h.who.wallet }),
		"get_caller_jwt_subject": str(func() string { return h.who.wallet }),
		"get_caller_device_id":   str(func() string { return h.who.session }),
		"get_caller_device_state": str(func() string {
			if h.who.session == "" {
				return ""
			}
			return "active"
		}),
		"get_request_id": str(func() string { h.reqN++; return fmt.Sprintf("req-%d", h.reqN) }),
		// The first-generation reads: the rows as a bare JSON list; a failure is
		// an empty answer (oramahost.DBQueryInto reads "" as a failed call).
		"db_query": func(ctx context.Context, m api.Module, st []uint64) {
			rows, _, err := h.run(read(m, st[0], st[1]), args(read(m, st[2], st[3])))
			if err != nil {
				h.logs = append(h.logs, "HOST db_query: "+err.Error())
				st[0] = 0
				return
			}
			st[0] = give(ctx, m, asJSON(rows))
		},
		"db_execute": func(ctx context.Context, m api.Module, st []uint64) {
			_, changed, err := h.run(read(m, st[0], st[1]), args(read(m, st[2], st[3])))
			if err != nil {
				h.logs = append(h.logs, "HOST db_execute: "+err.Error())
				st[0] = 0
				return
			}
			st[0] = uint64(changed)
		},
		"db_query_v2": func(ctx context.Context, m api.Module, st []uint64) {
			rows, _, err := h.run(read(m, st[0], st[1]), args(read(m, st[2], st[3])))
			if err != nil {
				st[0] = give(ctx, m, asJSON(map[string]interface{}{"error": err.Error()}))
				return
			}
			st[0] = give(ctx, m, asJSON(map[string]interface{}{"rows": rows}))
		},
		"db_execute_v2": func(ctx context.Context, m api.Module, st []uint64) {
			_, changed, err := h.run(read(m, st[0], st[1]), args(read(m, st[2], st[3])))
			if err != nil {
				st[0] = give(ctx, m, asJSON(map[string]interface{}{"error": err.Error()}))
				return
			}
			st[0] = give(ctx, m, asJSON(map[string]interface{}{"rows_affected": changed}))
		},
		"db_transaction": func(ctx context.Context, m api.Module, st []uint64) {
			st[0] = give(ctx, m, asJSON(h.tx(ops(read(m, st[0], st[1])), false)))
		},
		"db_query_batch": func(ctx context.Context, m api.Module, st []uint64) {
			st[0] = give(ctx, m, asJSON(h.tx(ops(read(m, st[0], st[1])), true)))
		},
		"exec_and_publish": func(ctx context.Context, m api.Module, st []uint64) {
			res := h.tx(ops(read(m, st[0], st[1])), false)
			if res["committed"] == true {
				h.publish++
				res["published"] = true
			}
			st[0] = give(ctx, m, asJSON(res))
		},
		"cache_get": func(ctx context.Context, m api.Module, st []uint64) {
			st[0] = give(ctx, m, h.cache[read(m, st[0], st[1])])
		},
		"cache_set": func(ctx context.Context, m api.Module, st []uint64) {
			h.cache[read(m, st[0], st[1])] = read(m, st[2], st[3])
		},
		"cache_incr": func(ctx context.Context, m api.Module, st []uint64) {
			k := read(m, st[0], st[1])
			h.counters[k]++
			st[0] = h.counters[k]
		},
		"cache_incr_by": func(ctx context.Context, m api.Module, st []uint64) {
			k := read(m, st[0], st[1])
			h.counters[k] += st[2]
			st[0] = h.counters[k]
		},
		"pubsub_publish": func(ctx context.Context, m api.Module, st []uint64) {
			h.publish++
			h.published = append(h.published, publication{read(m, st[0], st[1]), read(m, st[2], st[3])})
			st[0] = 1
		},
		"pubsub_publish_batch": func(ctx context.Context, m api.Module, st []uint64) {
			h.publish++
			st[0] = 1
		},
		"push_send_v2": func(ctx context.Context, m api.Module, st []uint64) {
			h.pushes++
			h.pushLegs = append(h.pushLegs, pushLeg{read(m, st[0], st[1]), read(m, st[2], st[3])})
			st[0] = give(ctx, m, `{"ok":true,"devices_attempted":0,"devices_succeeded":0,"results":[]}`)
		},
		"function_invoke_async": func(ctx context.Context, m api.Module, st []uint64) { st[0] = 1 },
		"log_info": func(ctx context.Context, m api.Module, st []uint64) {
			h.logs = append(h.logs, read(m, st[0], st[1]))
		},
		"log_error": func(ctx context.Context, m api.Module, st []uint64) {
			h.logs = append(h.logs, "ERROR "+read(m, st[0], st[1]))
		},
	}
}
