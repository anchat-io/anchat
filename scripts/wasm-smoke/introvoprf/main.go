// Runs the TinyGo build of introvoprf-guest (serverless/introvoprf) under wazero, the
// engine Orama runs functions on (command mode, stdin, real clocks, the WASI
// random source), with tests/vectors/voprf.json, tests/vectors/poprf.json,
// tests/vectors/directory.json and tests/vectors/glog-voprf.json on stdin, and prints what the guest
// measured. The Go tests use the standard toolchain; only the built wasm shows what TinyGo's
// subset lacks.
//
// Usage: go run ./introvoprf -wasm <smoke.wasm> -vectors <voprf.json> -poprf <poprf.json> -directory <directory.json> -glog <glog-voprf.json>
// (scripts/introvoprf-wasm-smoke.mjs). Exit 0 holds, 1 a check failed.
package main

import (
	"bytes"
	"context"
	"encoding/json"
	"flag"
	"fmt"
	"os"
	"time"

	"github.com/tetratelabs/wazero"
	"github.com/tetratelabs/wazero/imports/wasi_snapshot_preview1"
)

func main() {
	wasmPath := flag.String("wasm", "", "the built smoke wasm")
	vectorsPath := flag.String("vectors", "", "tests/vectors/voprf.json")
	poprfPath := flag.String("poprf", "", "tests/vectors/poprf.json")
	directoryPath := flag.String("directory", "", "tests/vectors/directory.json")
	glogPath := flag.String("glog", "", "tests/vectors/glog-voprf.json")
	flag.Parse()
	code, err := os.ReadFile(*wasmPath)
	if err != nil {
		fail("%v", err)
	}
	voprf, err := os.ReadFile(*vectorsPath)
	if err != nil {
		fail("%v", err)
	}
	directory, err := os.ReadFile(*directoryPath)
	if err != nil {
		fail("%v", err)
	}
	glog, err := os.ReadFile(*glogPath)
	if err != nil {
		fail("%v", err)
	}
	poprf, err := os.ReadFile(*poprfPath)
	if err != nil {
		fail("%v", err)
	}
	vectors, err := json.Marshal(map[string]json.RawMessage{"voprf": voprf, "poprf": poprf, "directory": directory, "glog": glog})
	if err != nil {
		fail("%v", err)
	}

	ctx := context.Background()
	rt := wazero.NewRuntime(ctx)
	defer rt.Close(ctx)
	wasi_snapshot_preview1.MustInstantiate(ctx, rt)
	compiled, err := rt.CompileModule(ctx, code)
	if err != nil {
		fail("compile: %v", err)
	}
	for _, f := range compiled.ImportedFunctions() {
		if mod, name, _ := f.Import(); mod != "wasi_snapshot_preview1" {
			fail("the package imports %s.%s: introvoprf must need no host function", mod, name)
		}
	}
	var out, errOut bytes.Buffer
	cfg := wazero.NewModuleConfig().
		WithStdin(bytes.NewReader(vectors)).WithStdout(&out).WithStderr(&errOut).
		WithSysWalltime().WithSysNanotime().WithRandSource(randReader{}).
		WithStartFunctions("_start")
	started := time.Now()
	_, err = rt.InstantiateModule(ctx, compiled, cfg)
	if ee, ok := err.(interface{ ExitCode() uint32 }); ok && ee.ExitCode() == 0 {
		err = nil
	}
	var res struct {
		Ok      bool             `json:"ok"`
		Failure string           `json:"failure"`
		Checks  int              `json:"checks"`
		Timings map[string]int64 `json:"timings_us"`
	}
	if jerr := json.Unmarshal(out.Bytes(), &res); jerr != nil || err != nil || !res.Ok {
		fail("the wasm did not hold: err=%v failure=%q\nstdout: %s\nstderr: %s", err, res.Failure, out.String(), errOut.String())
	}
	fmt.Printf("introvoprf wasm smoke: %d checks held in %s\n", res.Checks, time.Since(started).Round(time.Millisecond))
	for _, k := range []string{"evaluate", "derive_key", "batch_of_20", "batch_of_60", "directory_tag", "glog_verify_8"} {
		fmt.Printf("  %-14s %8d µs\n", k, res.Timings[k])
	}
}

func fail(f string, a ...interface{}) {
	fmt.Fprintf(os.Stderr, "introvoprf-wasm-smoke: "+f+"\n", a...)
	os.Exit(1)
}
