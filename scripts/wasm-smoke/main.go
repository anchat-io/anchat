// wasm-smoke runs a TinyGo-built AnChat migrate wasm the way the Orama engine
// does (wazero, command mode, request body on stdin, real clocks) against a
// stub "orama" host that answers the database calls like the gateway.
//
// Why it exists: `go test` compiles with the standard Go
// toolchain, where encoding/json and errors.As just work. TinyGo ships a
// reflect subset, and one call to errors.As made the FIRST json decode of any
// struct panic ("reflect: unimplemented: AssignableTo with interface") — the
// function died at instantiation on devnet, with every Go test green. Only
// running the built wasm can see that class of defect.
//
// Usage: go run . -wasm <path to function.wasm>   (scripts/migrate-wasm-smoke.mjs)
// Exit 0: every scenario held. Exit 1: one did not, and it says which.
package main

import (
	"bytes"
	"context"
	"encoding/json"
	"flag"
	"fmt"
	"os"
	"regexp"
	"sort"
	"strings"

	"github.com/tetratelabs/wazero"
	"github.com/tetratelabs/wazero/api"
	"github.com/tetratelabs/wazero/imports/wasi_snapshot_preview1"
)

// maxOps is what Orama refuses to run in one transaction.
const maxOps = 100

type op struct {
	Kind string        `json:"kind"`
	SQL  string        `json:"sql"`
	Args []interface{} `json:"args"`
}

type tx struct {
	statements int
	markers    int
}

// host is the stub namespace one scenario runs against.
type host struct {
	applied map[int]string // the stub's schema_migrations
	txs     []tx
	failTx  int // 1-based transaction to roll back, 0 = none
	logs    []string
}

var marker = regexp.MustCompile(`(?is)^\s*INSERT INTO schema_migrations`)

func (h *host) write(ctx context.Context, m api.Module, b []byte) uint64 {
	if len(b) == 0 {
		return 0
	}
	alloc := m.ExportedFunction("orama_alloc")
	if alloc == nil {
		alloc = m.ExportedFunction("malloc")
	}
	if alloc == nil {
		fatalf("the wasm exports neither orama_alloc nor malloc: the host cannot answer it")
	}
	r, err := alloc.Call(ctx, uint64(len(b)))
	if err != nil {
		fatalf("guest alloc: %v", err)
	}
	p := uint32(r[0])
	if !m.Memory().Write(p, b) {
		fatalf("guest memory write")
	}
	return uint64(p)<<32 | uint64(len(b))
}

func fatalf(f string, a ...interface{}) {
	fmt.Fprintf(os.Stderr, "wasm-smoke: "+f+"\n", a...)
	os.Exit(1)
}

func (h *host) functions() map[string]api.GoModuleFunction {
	return map[string]api.GoModuleFunction{
		"db_query_v2": api.GoModuleFunc(func(ctx context.Context, m api.Module, st []uint64) {
			q, _ := m.Memory().Read(uint32(st[0]), uint32(st[1]))
			rows := []map[string]interface{}{}
			if strings.Contains(string(q), "FROM schema_migrations") {
				for v, n := range h.applied {
					rows = append(rows, map[string]interface{}{"version": v, "name": n})
				}
				sort.Slice(rows, func(i, j int) bool { return rows[i]["version"].(int) < rows[j]["version"].(int) })
			}
			out, _ := json.Marshal(map[string]interface{}{"rows": rows})
			st[0] = h.write(ctx, m, out)
		}),
		"db_execute_v2": api.GoModuleFunc(func(ctx context.Context, m api.Module, st []uint64) {
			st[0] = h.write(ctx, m, []byte(`{"rows_affected":0}`))
		}),
		"db_transaction": api.GoModuleFunc(func(ctx context.Context, m api.Module, st []uint64) {
			raw, _ := m.Memory().Read(uint32(st[0]), uint32(st[1]))
			var req struct {
				Ops []op `json:"ops"`
			}
			if err := json.Unmarshal(raw, &req); err != nil {
				fatalf("db_transaction request is not the envelope the host reads: %v", err)
			}
			t := tx{statements: len(req.Ops)}
			for _, o := range req.Ops {
				if marker.MatchString(o.SQL) {
					t.markers++
				}
			}
			h.txs = append(h.txs, t)
			results := make([]map[string]interface{}, len(req.Ops))
			for i := range results {
				results[i] = map[string]interface{}{"kind": "exec", "rows_affected": 1}
			}
			res := map[string]interface{}{"results": results, "committed": true}
			if h.failTx == len(h.txs) {
				res = map[string]interface{}{
					"results":      []map[string]interface{}{{"kind": "exec", "error": "stub failure", "code": "CONSTRAINT_VIOLATION"}},
					"committed":    false,
					"failed_index": 0,
				}
			} else {
				for _, o := range req.Ops {
					if marker.MatchString(o.SQL) {
						h.applied[int(o.Args[0].(float64))] = fmt.Sprint(o.Args[1])
					}
				}
			}
			out, _ := json.Marshal(res)
			st[0] = h.write(ctx, m, out)
		}),
		"log_info": api.GoModuleFunc(func(ctx context.Context, m api.Module, st []uint64) {
			s, _ := m.Memory().Read(uint32(st[0]), uint32(st[1]))
			h.logs = append(h.logs, string(s))
		}),
	}
}

type runner struct {
	ctx      context.Context
	rt       wazero.Runtime
	compiled wazero.CompiledModule
	current  *host
	n        int
}

// run instantiates the function once with body on stdin, as the engine does
// for an invocation, and returns what it wrote to stdout.
func (r *runner) run(h *host, body string) (stdout string, err error) {
	r.current = h
	r.n++
	var out, errOut bytes.Buffer
	cfg := wazero.NewModuleConfig().
		WithName(fmt.Sprintf("fn-%d", r.n)).
		WithStdin(strings.NewReader(body)).WithStdout(&out).WithStderr(&errOut).
		WithArgs("migrate").WithSysWalltime().WithSysNanotime().
		WithStartFunctions("_start")
	_, err = r.rt.InstantiateModule(r.ctx, r.compiled, cfg)
	if ee, ok := err.(interface{ ExitCode() uint32 }); ok && ee.ExitCode() == 0 {
		err = nil
	}
	if err != nil {
		return out.String(), fmt.Errorf("%w\nstdout: %s\nstderr: %s", err, out.String(), errOut.String())
	}
	return out.String(), nil
}

type ack struct {
	Ok     bool            `json:"ok"`
	Result json.RawMessage `json:"result"`
	Error  struct {
		Code    string `json:"code"`
		Message string `json:"message"`
	} `json:"error"`
}

func main() {
	wasmPath := flag.String("wasm", "", "path to the built migrate function.wasm")
	flag.Parse()
	code, err := os.ReadFile(*wasmPath)
	if err != nil {
		fatalf("%v", err)
	}

	ctx := context.Background()
	rt := wazero.NewRuntime(ctx)
	defer rt.Close(ctx)
	wasi_snapshot_preview1.MustInstantiate(ctx, rt)
	compiled, err := rt.CompileModule(ctx, code)
	if err != nil {
		fatalf("compile %s: %v", *wasmPath, err)
	}

	r := &runner{ctx: ctx, rt: rt, compiled: compiled}
	b := rt.NewHostModuleBuilder("orama")
	stubs := (&host{}).functions()
	for _, f := range compiled.ImportedFunctions() {
		mod, name, _ := f.Import()
		if mod != "orama" {
			continue
		}
		name, params, results := name, f.ParamTypes(), f.ResultTypes()
		var fn api.GoModuleFunction
		if _, known := stubs[name]; known {
			// Answer through the host of the running scenario.
			fn = api.GoModuleFunc(func(ctx context.Context, m api.Module, st []uint64) {
				r.current.functions()[name].Call(ctx, m, st)
			})
		} else {
			// Every other host call (caller identity, clocks, env) answers zero.
			fn = api.GoModuleFunc(func(ctx context.Context, m api.Module, st []uint64) {
				for i := range st {
					st[i] = 0
				}
			})
		}
		b.NewFunctionBuilder().WithGoModuleFunction(fn, params, results).Export(name)
	}
	if _, err := b.Instantiate(ctx); err != nil {
		fatalf("host module: %v", err)
	}

	failures := 0
	check := func(scenario string, ok bool, f string, a ...interface{}) {
		if !ok {
			failures++
			fmt.Printf("FAIL  %s: %s\n", scenario, fmt.Sprintf(f, a...))
		}
	}
	decode := func(scenario, stdout string) (ack, bool) {
		var a ack
		if err := json.Unmarshal([]byte(stdout), &a); err != nil {
			check(scenario, false, "stdout is not an ack envelope: %q", stdout)
			return a, false
		}
		return a, true
	}
	fresh := func() *host { return &host{applied: map[int]string{}} }

	// 1. status on an empty namespace: the request decode, schema_migrations
	// read through DBQueryV2 into a struct slice, the ack encode.
	const s1 = "status on an empty namespace"
	h := fresh()
	out, err := r.run(h, `{"action":"status"}`)
	check(s1, err == nil, "%v", err)
	var pending int
	if err == nil {
		if a, ok := decode(s1, out); ok {
			var res struct {
				AppliedCount int      `json:"applied_count"`
				PendingCount int      `json:"pending_count"`
				AppliedAll   []string `json:"applied_all"`
			}
			_ = json.Unmarshal(a.Result, &res)
			pending = res.PendingCount
			check(s1, a.Ok && res.AppliedCount == 0 && res.PendingCount > 0 && len(res.AppliedAll) == 0,
				"want ok, nothing applied, something pending; got %s", out)
			check(s1, len(h.txs) == 0, "status wrote %d transactions", len(h.txs))
		}
	}

	// 2. apply on an empty namespace (the default action, empty stdin as well).
	for _, body := range []string{`{}`, ``} {
		s2 := fmt.Sprintf("apply on an empty namespace (stdin %q)", body)
		h = fresh()
		out, err = r.run(h, body)
		check(s2, err == nil, "%v", err)
		if err != nil {
			continue
		}
		a, ok := decode(s2, out)
		if !ok {
			continue
		}
		var res struct {
			Applied int `json:"applied"`
		}
		_ = json.Unmarshal(a.Result, &res)
		check(s2, a.Ok && res.Applied == pending, "want ok and %d applied; got %s", pending, out)
		check(s2, len(h.applied) == pending, "the stub holds %d schema_migrations rows, want %d", len(h.applied), pending)
		markers := 0
		for i, t := range h.txs {
			markers += t.markers
			check(s2, t.statements <= maxOps, "transaction %d holds %d statements, over the %d Orama allows", i+1, t.statements, maxOps)
			check(s2, t.markers <= 1, "transaction %d records %d migrations: one transaction holds one migration", i+1, t.markers)
		}
		check(s2, markers == pending, "%d schema_migrations rows were written, want %d", markers, pending)
		if body == `{}` {
			// 3. the same namespace again: nothing pending, nothing written.
			const s3 = "apply on a namespace that is up to date"
			again := &host{applied: h.applied}
			out, err = r.run(again, `{}`)
			check(s3, err == nil, "%v", err)
			if err == nil {
				if a, ok := decode(s3, out); ok {
					var res struct {
						Applied int `json:"applied"`
					}
					_ = json.Unmarshal(a.Result, &res)
					check(s3, a.Ok && res.Applied == 0 && len(again.txs) == 0, "want ok, 0 applied, no transaction; got %s (%d transactions)", out, len(again.txs))
				}
			}
			// 4. and status of it.
			const s4 = "status on a namespace that is up to date"
			out, err = r.run(&host{applied: h.applied}, `{"action":"status"}`)
			check(s4, err == nil, "%v", err)
			if err == nil {
				if a, ok := decode(s4, out); ok {
					var res struct {
						PendingCount int `json:"pending_count"`
					}
					_ = json.Unmarshal(a.Result, &res)
					check(s4, a.Ok && res.PendingCount == 0, "want ok and nothing pending; got %s", out)
				}
			}
		}
	}

	// 5. a transaction the database refuses: the run stops there, says which
	// statement, and says it rolled back (the error path reads the typed
	// failure, the code TinyGo broke on).
	const s5 = "apply when the database refuses a transaction"
	h = fresh()
	h.failTx = 3
	out, err = r.run(h, `{}`)
	check(s5, err == nil, "%v", err)
	if err == nil {
		if a, ok := decode(s5, out); ok {
			check(s5, !a.Ok && a.Error.Code == "MIGRATION_FAILED" && strings.Contains(a.Error.Message, "rolled back") && strings.Contains(a.Error.Message, "stmt "),
				"want MIGRATION_FAILED naming the statement and the rollback; got %s", out)
			check(s5, len(h.txs) == 3, "the run went on after the refused transaction: %d transactions", len(h.txs))
		}
	}

	// 6. an unknown action: the request decode and the error ack.
	const s6 = "unknown action"
	out, err = r.run(fresh(), `{"action":"nope"}`)
	check(s6, err == nil, "%v", err)
	if err == nil {
		if a, ok := decode(s6, out); ok {
			check(s6, !a.Ok && a.Error.Code == "VALIDATION_FAILED", "want VALIDATION_FAILED; got %s", out)
		}
	}

	if failures > 0 {
		fmt.Printf("wasm-smoke: %d check(s) failed on %s\n", failures, *wasmPath)
		os.Exit(1)
	}
	fmt.Printf("wasm-smoke: ok (%d migrations applied on an empty namespace, %s)\n", pending, *wasmPath)
}
