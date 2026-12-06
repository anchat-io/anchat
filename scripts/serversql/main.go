// serversql — every SQL statement the serverless functions hand the host,
// found by the Go type checker and evaluated from the source.
//
// The first version of the server SQL lint read Go source with regular
// expressions; the second counted a statement built at run time as checked
// once a test had executed its call site. Repeated reviews showed the shape of
// both: every rule closed one gap and left the next, because neither is how a
// statement is known. This follows what tools like sqlc and sqlx enforce: a
// statement is checked against the schema only when it is KNOWN from the code,
// and anything that is not known is an explicit, reviewed exception. A test
// that ran a statement proves that one statement, never the ones it did not
// build.
//
// SINKS. SQL reaches the host through the first argument of four raw imports
// (rawDBQuery, rawDBQueryV2, rawDBExecute, rawDBExecuteV2) — however the
// pointer is taken from the string — and through the SQL field of an
// `oramahost.DBOp`, which the batch and transaction calls send. A function is
// a sink for one of its string parameters when that parameter reaches one of
// those, or another sink, unchanged — computed to a fixpoint.
//
// SITES. Every place SQL is handed over: a sink call, a raw import call, a
// DBOp literal (keyed or positional), an assignment to a DBOp's SQL field. A
// site that only forwards its function's own sink parameter is not a site (its
// callers are). A sink — or a function whose statement waits on its
// parameters — used as a value rather than called is a site that cannot be
// read: the calls made through the value are not seen.
//
// EVALUATION is a closed set of rules over the code as written, each of which
// yields EVERY spelling a statement can take, or says it cannot:
//   - constants, with the type checker's scopes, and `+`;
//   - a variable by every value it is ever given, a struct by its fields, a
//     list by its items; a declaration without a value counts its zero value
//     unless every path assigns it first; a field written again, for certain,
//     before the read does not count what it held before;
//   - nothing is read through a pointer, nor behind a list, map or pointer an
//     element of a list holds: SQL is kept in plain values — strings,
//     structs, and lists a variable holds — which is what makes the next rule
//     enough (7: every remaining way to change a value
//     under another name went through one of those);
//   - a value that may have been changed through another name is not read: a
//     variable whose address is taken, or anything reached through a pointer,
//     slice or map that was copied, sliced, stored, or handed to code that
//     writes through it (a function in the tree is followed; one outside is
//     taken to write);
//   - a function's results over its reachable returns, its parameters (and
//     receiver) bound to the call's arguments; a function that assigns a named
//     result is not read (a deferred closure can set it);
//   - a parameter not bound is evaluated at every call of its function
//     instead, with that call's arguments — so SQL passed into a shared helper,
//     loose or inside a struct, or chosen by a key it is given, is checked for
//     each caller, never once for all;
//   - a value that is one of a known set — a loop over a fixed list, a struct
//     or pointer given several whole values — is tried one at a time, the same
//     choice everywhere it is read in the statement; a map of fixed entries is
//     looked up with the key the caller gives, and a key it does not hold is
//     reported;
//   - an `if` that guards a statement or an assignment is decided when its
//     condition is known under the bindings: a statement the code cannot
//     build there is not spelled;
//   - text built up in a variable (`+=`, appends to a byte list, a repeat)
//     is spelled after one pass of its loop and after two, with a separator
//     the first pass skips skipped there, and a cut of its end applied where
//     it is certain to run; a list joined into the text is spelled with each
//     item alone and its first item twice, so each is checked in its place and
//     the separator in its context;
//   - a well-formed list of bound values (`?`, separated by commas) is the
//     marker "\x00VALUES\x00", which the caller renders as `?` or as a row
//     as wide as the column list it fills.
//
// NOT CHECKED, by design: how many values a list binds (how many passes a
// loop makes), and the form with none — a loop that makes no pass, a list
// left empty. Whether an empty one can reach the host is a matter of the
// code's own guards (`if len(devices) == 0 { return nil }`), on a different
// variable than the one the text is built in, which the reader does not tie
// to the loop; spelling it would refuse correct code. Every name is checked,
// and the syntax of every form that holds something.
//
// In a function with a goto, "after" in the source is not "after" when it
// runs, so the rules that depend on order (zero values, overwrites, cuts) do
// not apply there.
//
// Anything else is DYNAMIC, with the expression that made it so. A dynamic
// site passes the lint only with `// sql-lint: unchecked — <reason>` on it or
// the line above — and a marker cannot excuse SQL that comes from a
// parameter, since it would speak for callers nobody listed.
//
// Output: JSON on stdout. Exit 1 when the code does not type-check: a lint that
// cannot read the code must not report it clean.
//
// Usage: go run . <serverless-dir>
package main

import (
	"bytes"
	"encoding/json"
	"fmt"
	"go/ast"
	"go/build"
	"go/build/constraint"
	"go/constant"
	"go/importer"
	"go/parser"
	"go/printer"
	"go/token"
	"go/types"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
)

const ohPath = "anchat/serverless/oramahost"

// introvoprf is the one shared module besides oramahost, and the one module of
// the tree that builds against code from outside it (intro tokens): a
// VOPRF needs a vetted prime-order group, and the server's half is RFC 9497
// over ristretto255 from github.com/gtank/ristretto255 on
// filippo.io/edwards25519, the pair a dependency review chose (writing the curve
// arithmetic here instead is the risk it avoids). Like oramahost it holds no
// SQL. It may build against the standard library and those two modules at
// exactly these versions, their go.sum hashes pinned below: a third module,
// another version or another hash is refused by name, so what the reader
// reads, what TinyGo builds and what the checksum database vouched for stay
// one thing. A function may require it the way it requires oramahost (require
// v0.0.0 + replace ../introvoprf), and then carries the same pinned lines.
//
// This branch of the lint owes a dual review (the change that added it is
// waiting for it). Changing a version or a hash here is a dependency upgrade:
// its cooldown, the module's facts checked again, and that review again.
const ivPath = "anchat/serverless/introvoprf"

const ivModule = "introvoprf"

// ivRequires: introvoprf's go.mod requires these and nothing else, and a
// function that requires introvoprf lists them too (Go's pruned module graph
// needs them there), one per line.
var ivRequires = []string{
	"require github.com/gtank/ristretto255 v0.2.0",
	"require filippo.io/edwards25519 v1.2.0",
}

// ivSums: the go.sum of introvoprf, and of a function that requires it, is
// exactly these lines (the module and go.mod hashes the checksum database
// served for the two versions above). edwards25519 v1.2.0, not the v1.1.0
// gtank asks for: every release before v1.1.1 has GO-2026-4503.
var ivSums = []string{
	"filippo.io/edwards25519 v1.2.0 h1:crnVqOiS4jqYleHd9vaKZ+HKtHfllngJIiOpNpoJsjo=",
	"filippo.io/edwards25519 v1.2.0/go.mod h1:xzAOLCNug/yB62zG1bQ8uziwrIqIuxhctzJT18Q77mc=",
	"github.com/gtank/ristretto255 v0.2.0 h1:LeOuWr6giplWkkMizx2emfG03SRPJqKt1nfIHLVHQ/0=",
	"github.com/gtank/ristretto255 v0.2.0/go.mod h1:OJ1ox/dWcp7sJ5grYDcZ+kkHYuj5nelW5aaL7ESVXBw=",
}

// introvoprf and the functions that require it take the same go line as every
// other module: edwards25519 v1.2.0's go.mod says `go 1.24.0`, below goVersion,
// so it asks nothing of the module that builds against it, and `go mod tidy`
// keeps `go <goVersion>` and writes no toolchain line (measured with
// go1.27.4). Under Go 1.24 it forced `go 1.24.0` and a `toolchain go1.24.N`
// there, which this lint allowed to those modules alone; neither is allowed now.

// ValuesMarker stands for a list of bound values in an evaluated statement.
const ValuesMarker = "\x00VALUES\x00"

// maxCandidates bounds how many spellings one value may evaluate to.
const maxCandidates = 64

// maxDepth bounds how far a parameter is followed up the callers.
const maxDepth = 8

// maxChoices bounds how many values of a known set one statement may try at
// once (nested choices multiply).
const maxChoices = 6

// rawSQL: the host imports whose FIRST argument is SQL.
var rawSQL = map[string]bool{"rawDBQuery": true, "rawDBQueryV2": true, "rawDBExecute": true, "rawDBExecuteV2": true}

// A list of bound values: `?` and separators, nothing else.
var valueText = regexp.MustCompile(`^[\s?,]*$`)

// What may stand between the items of a list joined into a statement.
var listSeparator = regexp.MustCompile(`(?i)^\s*(,|or|and)?\s*$`)

type site struct {
	File      string   `json:"file"`
	Line      int      `json:"line"`
	EndLine   int      `json:"endLine"`
	Module    string   `json:"module"`
	SQL       []string `json:"sql,omitempty"`
	Dynamic   string   `json:"dynamic,omitempty"`
	Static    bool     `json:"static"`
	FromParam bool     `json:"fromParam,omitempty"`
	Unchecked string   `json:"unchecked,omitempty"`
}

type marker struct {
	File   string `json:"file"`
	Line   int    `json:"line"`
	Reason string `json:"reason"`
	Used   bool   `json:"used"`
}

type output struct {
	Sites   []site   `json:"sites"`
	Sinks   []string `json:"sinks"`
	Markers []marker `json:"markers"`
}

type pkg struct {
	module string
	dir    string
	files  []*ast.File
	info   *types.Info
	types  *types.Package
}

var fset = token.NewFileSet()

func main() {
	if len(os.Args) != 2 {
		fail("usage: serversql <serverless-dir>")
	}
	root, err := filepath.Abs(os.Args[1])
	if err != nil {
		fail(err.Error())
	}
	checkTinygoTags()
	checkNoWorkspace(root)
	checkGoVersion(root)
	src := importer.ForCompiler(fset, "source", nil)

	oh := load(root, "oramahost", ohPath, src)
	pkgs := []*pkg{oh}
	var iv *pkg
	if _, err := os.Stat(filepath.Join(root, ivModule, "go.mod")); err == nil {
		iv = load(root, ivModule, ivPath, exportImporter(filepath.Join(root, ivModule)))
		pkgs = append(pkgs, iv)
	}
	imp := importerFunc(func(path string) (*types.Package, error) {
		if path == ohPath {
			return oh.types, nil
		}
		if path == ivPath {
			if iv == nil {
				return nil, fmt.Errorf("%s is imported and serverless/%s is not there", ivPath, ivModule)
			}
			return iv.types, nil
		}
		return src.Import(path)
	})

	entries, err := os.ReadDir(root)
	if err != nil {
		fail(err.Error())
	}
	for _, e := range entries {
		if !e.IsDir() || e.Name() == "oramahost" || e.Name() == ivModule {
			continue
		}
		if _, err := os.Stat(filepath.Join(root, e.Name(), "go.mod")); err != nil {
			continue
		}
		pkgs = append(pkgs, load(root, e.Name(), "main", imp))
	}

	ev := newEvaluator(pkgs)
	ev.sinks = findSinks(oh)
	ev.collectSites()

	var out output
	for f := range ev.sinks {
		out.Sinks = append(out.Sinks, f.Name())
	}
	sort.Strings(out.Sinks)
	out.Sites = ev.resolve(root)
	// Stable and total, so the same tree gives the same output byte for byte.
	sort.SliceStable(out.Sites, func(i, j int) bool {
		a, b := out.Sites[i], out.Sites[j]
		if a.File != b.File {
			return a.File < b.File
		}
		if a.Line != b.Line {
			return a.Line < b.Line
		}
		if a.EndLine != b.EndLine {
			return a.EndLine < b.EndLine
		}
		if a.Dynamic != b.Dynamic {
			return a.Dynamic < b.Dynamic
		}
		return strings.Join(a.SQL, "\x00") < strings.Join(b.SQL, "\x00")
	})
	out.Markers = ev.markerList(root)
	if err := json.NewEncoder(os.Stdout).Encode(out); err != nil {
		fail(err.Error())
	}
}

func fail(msg string) {
	fmt.Fprintln(os.Stderr, "serversql: "+msg)
	os.Exit(1)
}

type importerFunc func(path string) (*types.Package, error)

func (f importerFunc) Import(path string) (*types.Package, error) { return f(path) }

// tinygoTags: the build tags TinyGo sets for `-target wasi`, which is what
// builds every function (`tinygo info -target wasi`, TinyGo 0.44). The files
// read are the files that ship: a file only TinyGo builds would otherwise go
// into the wasm unread. checkTinygoTags holds the list to
// the TinyGo installed, where there is one.
// goVersion: the Go every module is built with — its go.mod's `go` line, and
// the release tags (`go1.N`) the reader judges build constraints by. A
// module asking for another Go could switch the toolchain and the files it
// builds.
const goVersion = "1.27"

// releaseTags: go1.1 … go1.<goVersion minor>.
func releaseTags() []string {
	var minor int
	fmt.Sscanf(goVersion, "1.%d", &minor)
	out := make([]string, 0, minor)
	for i := 1; i <= minor; i++ {
		out = append(out, fmt.Sprintf("go1.%d", i))
	}
	return out
}

var tinygoTags = []string{"tinygo.wasm", "tinygo", "purego", "osusergo", "math_big_pure_go",
	"gc.precise", "scheduler.asyncify", "tinygo.unwind.asyncify", "serial.none", "tinygo.unicore"}

// knownTag: a tag whose value in the shipped build the reader knows.
func knownTag(tag string) bool {
	if tag == "wasip1" || tag == "wasm" || tag == "ignore" || strings.HasPrefix(tag, "go1.") {
		return true
	}
	for _, t := range tinygoTags {
		if t == tag {
			return true
		}
	}
	return false
}

// checkTinygoTags fails when the TinyGo on this machine — the one a deploy
// builds with — sets other tags than the reader assumes.
func checkTinygoTags() {
	path, err := exec.LookPath("tinygo")
	if err != nil {
		return // no TinyGo here, so nothing is built here either (CI)
	}
	out, err := exec.Command(path, "info", "-target", "wasi").Output()
	if err != nil {
		fail("tinygo info -target wasi: " + err.Error())
	}
	for _, line := range strings.Split(string(out), "\n") {
		if rest, ok := strings.CutPrefix(strings.TrimSpace(line), "build tags:"); ok {
			got := strings.Fields(rest)
			if strings.Join(got, " ") != strings.Join(tinygoTags, " ") {
				fail(fmt.Sprintf("TinyGo builds with tags %v; the reader assumes %v — update tinygoTags", got, tinygoTags))
			}
			return
		}
	}
	fail("tinygo info -target wasi printed no build tags")
}

// checkGoVersion fails when the Go a build here would use — TinyGo runs the
// `go` on the PATH, under the toolchain rules — is not goVersion.
func checkGoVersion(root string) {
	if t := os.Getenv("GOTOOLCHAIN"); t != "" && t != "auto" && t != "local" &&
		!strings.HasPrefix(t, "go"+goVersion+".") && t != "go"+goVersion {
		fail("GOTOOLCHAIN=" + t + ": the build would use another Go than go" + goVersion)
	}
	if _, err := exec.LookPath("tinygo"); err != nil {
		return // no TinyGo here, so nothing is built here either (CI)
	}
	cmd := exec.Command("go", "env", "GOVERSION")
	cmd.Dir = filepath.Join(root, "oramahost")
	out, err := cmd.Output()
	if err != nil {
		fail("go env GOVERSION: " + err.Error())
	}
	v := strings.TrimSpace(string(out))
	if v != "go"+goVersion && !strings.HasPrefix(v, "go"+goVersion+".") {
		fail(fmt.Sprintf("the build here would use %s; every module is go%s — set it, or update goVersion with the go lines", v, goVersion))
	}
}

// checkModuleShape: what a module builds against is what the reader reads —
// itself and serverless/oramahost, nothing else. A function's go.mod requires
// only oramahost and replaces it with exactly ../oramahost; oramahost's
// requires nothing; no vendor directory, and no go.work above, can point the
// build anywhere else. The one exception is introvoprf
// and the functions that require it (see ivPath): its two pinned modules, and
// their pinned go.sum, nothing more.
func checkModuleShape(root, module string) {
	if problem := moduleShapeProblem(root, module); problem != "" {
		fail(problem)
	}
}

// moduleShapeProblem is checkModuleShape's judgement: the first refusal, or "".
func moduleShapeProblem(root, module string) string {
	dir := filepath.Join(root, module)
	if _, err := os.Stat(filepath.Join(dir, "vendor")); err == nil {
		return module + ": a vendor directory — the build would read it, the reader does not"
	}
	// One package per module: a package below it would be built, and the
	// reader reads the module's own directory only.
	problem := ""
	err := filepath.WalkDir(dir, func(path string, d os.DirEntry, err error) error {
		if err != nil {
			return err
		}
		if problem == "" && !d.IsDir() && strings.HasSuffix(path, ".go") && filepath.Dir(path) != dir {
			problem = module + ": " + path + " — a package inside a function module is not read"
		}
		return nil
	})
	if err != nil {
		return err.Error()
	}
	if problem != "" {
		return problem
	}
	data, err := os.ReadFile(filepath.Join(dir, "go.mod"))
	if err != nil {
		return err.Error()
	}
	// A `require (` / `replace (` block is read as its lines, each with the
	// verb in front: `go mod tidy` groups the indirect requires of a module that
	// builds against introvoprf that way. Anywhere else a block stays refused,
	// as it always was (blockLine keeps the line to name).
	var lines []string
	block, blockLine := "", ""
	for _, line := range strings.Split(string(data), "\n") {
		line = strings.TrimSpace(line)
		if i := strings.Index(line, "//"); i >= 0 {
			line = strings.TrimSpace(line[:i])
		}
		switch {
		case line == "" || strings.HasPrefix(line, "module "):
		case block != "" && line == ")":
			block = ""
		case block != "":
			lines = append(lines, block+" "+line)
		case line == "require (" || line == "replace (":
			block = strings.TrimSuffix(line, " (")
			if blockLine == "" {
				blockLine = line
			}
		default:
			lines = append(lines, line)
		}
	}
	has := func(want string) bool {
		for _, l := range lines {
			if l == want {
				return true
			}
		}
		return false
	}
	ivRequire := "require " + ivPath + " v0.0.0"
	ivReplace := "replace " + ivPath + " => ../" + ivModule
	usesIV := module != "oramahost" && module != ivModule && (has(ivRequire) || has(ivReplace))

	allowed := map[string]bool{}
	want := map[string]bool{}
	switch {
	case module == "oramahost":
		allowed["go "+goVersion] = true
	case module == ivModule:
		allowed["go "+goVersion] = true
		for _, r := range ivRequires {
			allowed[r], want[r] = true, true
		}
	default:
		allowed["go "+goVersion] = true
		allowed["require "+ohPath+" v0.0.0"], want["require "+ohPath+" v0.0.0"] = true, true
		allowed["replace "+ohPath+" => ../oramahost"], want["replace "+ohPath+" => ../oramahost"] = true, true
		if usesIV {
			for _, r := range append([]string{ivRequire, ivReplace}, ivRequires...) {
				allowed[r], want[r] = true, true
			}
		}
	}
	if blockLine != "" && module != ivModule && !usesIV {
		return fmt.Sprintf("%s/go.mod: %q — a module builds against itself and ../oramahost only", module, blockLine)
	}
	for _, line := range lines {
		if allowed[line] {
			continue
		}
		if module == ivModule || usesIV {
			return fmt.Sprintf("%s/go.mod: %q — %s builds against the standard library, gtank/ristretto255 v0.2.0 and filippo.io/edwards25519 v1.2.0 only", module, line, ivModule)
		}
		return fmt.Sprintf("%s/go.mod: %q — a module builds against itself and ../oramahost only", module, line)
	}
	if usesIV && (!has(ivRequire) || !has(ivReplace)) {
		return module + "/go.mod: must require introvoprf and replace it with ../introvoprf"
	}
	for _, w := range ivRequires {
		if (module == ivModule || usesIV) && !has(w) {
			return fmt.Sprintf("%s/go.mod: must list %q, one per line", module, w)
		}
	}
	if module != "oramahost" && module != ivModule {
		for w := range want {
			if strings.Contains(w, ohPath) && !has(w) {
				return module + "/go.mod: must require oramahost and replace it with ../oramahost"
			}
		}
	}
	return goSumProblem(dir, module, module == ivModule || usesIV)
}

// goSumProblem: a module that builds against oramahost alone has nothing to
// sum; introvoprf, and a function that requires it, sum exactly ivSums.
func goSumProblem(dir, module string, pinned bool) string {
	data, err := os.ReadFile(filepath.Join(dir, "go.sum"))
	if err != nil && !os.IsNotExist(err) {
		return err.Error()
	}
	var lines []string
	for _, l := range strings.Split(string(data), "\n") {
		if l = strings.TrimSpace(l); l != "" {
			lines = append(lines, l)
		}
	}
	if !pinned {
		if len(lines) > 0 {
			return module + "/go.sum: a module that builds against ../oramahost only has nothing to sum"
		}
		return ""
	}
	pinnedSet := map[string]bool{}
	for _, l := range ivSums {
		pinnedSet[l] = true
	}
	seen := map[string]bool{}
	for _, l := range lines {
		if !pinnedSet[l] {
			return fmt.Sprintf("%s/go.sum: %q — not a line the lint pins (a module, version or hash of its own)", module, l)
		}
		seen[l] = true
	}
	for _, l := range ivSums {
		if !seen[l] {
			return fmt.Sprintf("%s/go.sum: lacks the pinned %q", module, l)
		}
	}
	return ""
}

// exportImporter types introvoprf's imports from the export data `go list`
// builds in its own module (wasip1/wasm, read-only module graph): the pinned
// versions its go.mod and go.sum select, never a version another go.mod in the
// module cache would. Run on first use, after the module's shape has passed.
func exportImporter(dir string) types.Importer {
	var gc types.Importer
	return importerFunc(func(path string) (*types.Package, error) {
		if gc == nil {
			cmd := exec.Command("go", "list", "-deps", "-export", "-tags", "purego",
				"-f", "{{.ImportPath}}\t{{.Export}}", ".")
			cmd.Dir = dir
			cmd.Env = append(os.Environ(), "GOOS=wasip1", "GOARCH=wasm", "GOFLAGS=-mod=readonly")
			var stderr bytes.Buffer
			cmd.Stderr = &stderr
			out, err := cmd.Output()
			if err != nil {
				fail(fmt.Sprintf("%s: go list -export: %v\n%s", filepath.Base(dir), err, stderr.String()))
			}
			exports := map[string]string{}
			for _, line := range strings.Split(strings.TrimSpace(string(out)), "\n") {
				if p, f, ok := strings.Cut(line, "\t"); ok && f != "" {
					exports[p] = f
				}
			}
			gc = importer.ForCompiler(fset, "gc", func(p string) (io.ReadCloser, error) {
				f, ok := exports[p]
				if !ok {
					return nil, fmt.Errorf("%s: no export data from go list in %s", p, dir)
				}
				return os.Open(f)
			})
		}
		return gc.Import(path)
	})
}

// checkNoWorkspace: no go.work from the serverless directory up, which would
// resolve modules past their go.mod.
func checkNoWorkspace(root string) {
	if w := os.Getenv("GOWORK"); w != "" && w != "off" {
		fail("GOWORK=" + w + ": a workspace resolves modules past their go.mod")
	}
	if f := os.Getenv("GOFLAGS"); strings.Contains(f, "-modfile") || strings.Contains(f, "-mod=vendor") {
		fail("GOFLAGS=" + f + ": the build would read another module file or a vendor directory")
	}
	for dir := root; ; dir = filepath.Dir(dir) {
		if _, err := os.Stat(filepath.Join(dir, "go.work")); err == nil {
			fail(filepath.Join(dir, "go.work") + ": a workspace resolves modules past their go.mod")
		}
		if parent := filepath.Dir(dir); parent == dir {
			return
		}
	}
}

// load parses and type-checks one package with the files that ship: the
// TinyGo wasip1/wasm build, which is what the host runs.
func load(root, module, path string, imp types.Importer) *pkg {
	checkModuleShape(root, module)
	dir := filepath.Join(root, module)
	ctx := build.Default
	ctx.GOOS = "wasip1"
	ctx.GOARCH = "wasm"
	ctx.CgoEnabled = true // TinyGo builds cgo files: they are listed, so they are seen
	ctx.BuildTags = tinygoTags
	ctx.ReleaseTags = releaseTags()
	ctx.Compiler = "gc"
	bp, err := ctx.ImportDir(dir, 0)
	if err != nil {
		fail(fmt.Sprintf("%s: %v", module, err))
	}
	// Every file that ships is read: the reader parses GoFiles only, so a file
	// the build takes by any other road fails here.
	if len(bp.CgoFiles) > 0 || len(bp.InvalidGoFiles) > 0 || len(bp.SFiles) > 0 ||
		len(bp.CFiles) > 0 || len(bp.SysoFiles) > 0 {
		fail(fmt.Sprintf("%s: files the build takes that the reader does not read: cgo %v, invalid %v, asm %v, c %v, syso %v",
			module, bp.CgoFiles, bp.InvalidGoFiles, bp.SFiles, bp.CFiles, bp.SysoFiles))
	}
	// A file whose build constraint names a tag the reader does not know might
	// be built by TinyGo or not: not guessed.
	entries, err := os.ReadDir(dir)
	if err != nil {
		fail(err.Error())
	}
	for _, e := range entries {
		if e.IsDir() || !strings.HasSuffix(e.Name(), ".go") {
			continue
		}
		f, err := parser.ParseFile(token.NewFileSet(), filepath.Join(dir, e.Name()), nil, parser.ParseComments|parser.PackageClauseOnly)
		if err != nil {
			fail(err.Error())
		}
		for _, cg := range f.Comments {
			for _, c := range cg.List {
				if !constraint.IsGoBuild(c.Text) {
					continue
				}
				expr, err := constraint.Parse(c.Text)
				if err != nil {
					fail(fmt.Sprintf("%s/%s: %v", module, e.Name(), err))
				}
				expr.Eval(func(tag string) bool {
					if !knownTag(tag) {
						fail(fmt.Sprintf("%s/%s: build tag %q — whether TinyGo builds this file is not known", module, e.Name(), tag))
					}
					return true
				})
			}
		}
	}
	p := &pkg{module: module, dir: dir}
	for _, name := range bp.GoFiles {
		f, err := parser.ParseFile(fset, filepath.Join(dir, name), nil, parser.ParseComments)
		if err != nil {
			fail(err.Error())
		}
		p.files = append(p.files, f)
	}
	p.info = &types.Info{
		Types:      map[ast.Expr]types.TypeAndValue{},
		Defs:       map[*ast.Ident]types.Object{},
		Uses:       map[*ast.Ident]types.Object{},
		Selections: map[*ast.SelectorExpr]*types.Selection{},
	}
	var errs []string
	conf := types.Config{Importer: imp, Error: func(err error) { errs = append(errs, err.Error()) }}
	p.types, _ = conf.Check(path, fset, p.files, p.info)
	if len(errs) > 0 {
		fail(fmt.Sprintf("%s does not type-check:\n  %s", module, strings.Join(errs, "\n  ")))
	}
	return p
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

func unparen(e ast.Expr) ast.Expr {
	for {
		p, ok := e.(*ast.ParenExpr)
		if !ok {
			return e
		}
		e = p.X
	}
}

// rawArg: the string a raw import's pointer argument is taken from —
// `strPtr(q)`, `unsafe.StringData(q)`, `&[]byte(q)[0]` all lead to q. A
// pointer that does not lead back to a string is left as it is, and reads as
// dynamic (a wrapper that did not use strPtr hid every caller).
func rawArg(info *types.Info, e ast.Expr) ast.Expr {
	cur := unparen(e)
	for {
		if tv, ok := info.Types[cur]; ok && tv.Type != nil && isString(tv.Type) {
			return cur
		}
		switch x := cur.(type) {
		case *ast.CallExpr:
			if len(x.Args) != 1 {
				return e
			}
			cur = unparen(x.Args[0])
		case *ast.UnaryExpr:
			if x.Op != token.AND {
				return e
			}
			cur = unparen(x.X)
		case *ast.IndexExpr:
			cur = unparen(x.X)
		case *ast.SliceExpr:
			cur = unparen(x.X)
		case *ast.StarExpr:
			cur = unparen(x.X)
		default:
			return e
		}
	}
}

func isString(t types.Type) bool {
	b, ok := t.Underlying().(*types.Basic)
	return ok && b.Info()&types.IsString != 0
}

func isList(t types.Type) bool {
	switch t.Underlying().(type) {
	case *types.Slice, *types.Map, *types.Array:
		return true
	}
	return false
}

func isBytes(t types.Type) bool {
	s, ok := t.Underlying().(*types.Slice)
	if !ok {
		return false
	}
	b, ok := s.Elem().Underlying().(*types.Basic)
	return ok && b.Kind() == types.Byte
}

func isDBOp(t types.Type) bool {
	if p, ok := t.(*types.Pointer); ok {
		t = p.Elem()
	}
	n, ok := t.(*types.Named)
	return ok && n.Obj().Name() == "DBOp" && n.Obj().Pkg() != nil && n.Obj().Pkg().Path() == ohPath
}

// dbopSQLIndex: the position of the SQL field in DBOp, for positional literals.
func dbopSQLIndex(t types.Type) int {
	if p, ok := t.(*types.Pointer); ok {
		t = p.Elem()
	}
	st, ok := t.Underlying().(*types.Struct)
	if !ok {
		return -1
	}
	for i := 0; i < st.NumFields(); i++ {
		if st.Field(i).Name() == "SQL" {
			return i
		}
	}
	return -1
}

// calleeFunc: the function a call names. A method expression (`T.m(recv,
// …)`), whose arguments are shifted by its receiver, names none: it is not
// followed, and is a use of the method as a value (isMethodExpr).
func calleeFunc(info *types.Info, call *ast.CallExpr) *types.Func {
	switch f := unparen(call.Fun).(type) {
	case *ast.Ident:
		fn, _ := info.Uses[f].(*types.Func)
		return fn
	case *ast.SelectorExpr:
		if isMethodExpr(info, f) {
			return nil
		}
		fn, _ := info.Uses[f.Sel].(*types.Func)
		return fn
	}
	return nil
}

func isMethodExpr(info *types.Info, sel *ast.SelectorExpr) bool {
	s, ok := info.Selections[sel]
	return ok && s.Kind() == types.MethodExpr
}

func rawName(call *ast.CallExpr) string {
	if id, ok := unparen(call.Fun).(*ast.Ident); ok {
		return id.Name
	}
	return ""
}

func builtinName(info *types.Info, call *ast.CallExpr) string {
	if id, ok := unparen(call.Fun).(*ast.Ident); ok {
		if _, ok := info.Uses[id].(*types.Builtin); ok {
			return id.Name
		}
	}
	return ""
}

// pkgFunc: "strings.Join" for a call of another package's function.
func pkgFunc(info *types.Info, call *ast.CallExpr) string {
	if sel, ok := unparen(call.Fun).(*ast.SelectorExpr); ok {
		if pk, ok := sel.X.(*ast.Ident); ok {
			if _, isPkg := info.Uses[pk].(*types.PkgName); isPkg {
				return pk.Name + "." + sel.Sel.Name
			}
		}
	}
	return ""
}

func varOf(info *types.Info, e ast.Expr) *types.Var {
	id, ok := unparen(e).(*ast.Ident)
	if !ok {
		return nil
	}
	if v, ok := info.Defs[id].(*types.Var); ok {
		return v
	}
	v, _ := info.Uses[id].(*types.Var)
	return v
}

// rootVar: the variable an lvalue or address belongs to — `v`, `v.f`, `v[i]`.
func rootVar(info *types.Info, e ast.Expr) *types.Var {
	for {
		switch x := unparen(e).(type) {
		case *ast.Ident:
			return varOf(info, x)
		case *ast.SelectorExpr:
			if _, ok := info.Selections[x]; !ok {
				v, _ := info.Uses[x.Sel].(*types.Var) // another package's variable
				return v
			}
			e = x.X
		case *ast.IndexExpr:
			e = x.X
		case *ast.SliceExpr:
			e = x.X
		case *ast.StarExpr:
			e = x.X
		default:
			return nil
		}
	}
}

// fieldNames: the fields a selection walks, embedded ones included.
func fieldNames(sel *types.Selection) []string {
	t := sel.Recv()
	var out []string
	for _, i := range sel.Index() {
		if p, ok := t.Underlying().(*types.Pointer); ok {
			t = p.Elem()
		}
		st, ok := t.Underlying().(*types.Struct)
		if !ok {
			return nil
		}
		f := st.Field(i)
		out = append(out, f.Name())
		t = f.Type()
	}
	return out
}

// fieldPath: `v.a.b` as the variable and the fields it walks.
func fieldPath(info *types.Info, e ast.Expr) (*types.Var, []string) {
	var path []string
	for {
		switch x := unparen(e).(type) {
		case *ast.Ident:
			return varOf(info, x), path
		case *ast.SelectorExpr:
			sel, ok := info.Selections[x]
			if !ok || sel.Kind() != types.FieldVal {
				return nil, nil
			}
			names := fieldNames(sel)
			if names == nil {
				return nil, nil
			}
			path = append(names, path...)
			e = x.X
		default:
			return nil, nil
		}
	}
}

func isPrefix(pre, of []string) bool {
	if len(pre) > len(of) {
		return false
	}
	for i := range pre {
		if pre[i] != of[i] {
			return false
		}
	}
	return true
}

func mentions(n ast.Node, v *types.Var, info *types.Info) bool {
	if n == nil {
		return false
	}
	found := false
	ast.Inspect(n, func(m ast.Node) bool {
		if id, ok := m.(*ast.Ident); ok && info.Uses[id] == v {
			found = true
		}
		return !found
	})
	return found
}

func hasBranch(n ast.Node) bool {
	found := false
	ast.Inspect(n, func(m ast.Node) bool {
		switch m.(type) {
		case *ast.FuncLit:
			return false
		case *ast.BranchStmt:
			found = true
		}
		return !found
	})
	return found
}

// terminates: a statement after which the rest of its list does not run.
func terminates(s ast.Stmt, info *types.Info) bool {
	switch x := s.(type) {
	case *ast.ReturnStmt:
		return true
	case *ast.BranchStmt:
		// A goto can land further down the same list, past what it skipped.
		return x.Tok == token.BREAK || x.Tok == token.CONTINUE
	case *ast.ExprStmt:
		if call, ok := x.X.(*ast.CallExpr); ok {
			return builtinName(info, call) == "panic"
		}
	case *ast.BlockStmt:
		return len(x.List) > 0 && terminates(x.List[len(x.List)-1], info)
	case *ast.IfStmt:
		if x.Else == nil {
			return false
		}
		return terminates(x.Body, info) && terminates(x.Else, info)
	}
	return false
}

// handOver: one place SQL is handed toward the host, and its SQL expression —
// or, with none, why it cannot be read.
type handOver struct {
	node ast.Node
	sql  ast.Expr
	why  string
}

func handOvers(p *pkg, n ast.Node, sinks map[*types.Func]int) []handOver {
	switch x := n.(type) {
	case *ast.CallExpr:
		if rawSQL[rawName(x)] && len(x.Args) > 0 {
			return []handOver{{node: x, sql: rawArg(p.info, x.Args[0])}}
		}
		if fn := calleeFunc(p.info, x); fn != nil {
			if idx, ok := sinks[fn]; ok && idx < len(x.Args) {
				return []handOver{{node: x, sql: x.Args[idx]}}
			}
		}
	case *ast.CompositeLit:
		t := p.info.Types[x].Type
		if t == nil || !isDBOp(t) {
			return nil
		}
		for i, el := range x.Elts {
			if kv, ok := el.(*ast.KeyValueExpr); ok {
				if k, ok := kv.Key.(*ast.Ident); ok && k.Name == "SQL" {
					return []handOver{{node: x, sql: kv.Value}}
				}
				continue
			}
			if i == dbopSQLIndex(t) {
				return []handOver{{node: x, sql: el}}
			}
		}
	case *ast.AssignStmt:
		var out []handOver
		for i, l := range x.Lhs {
			sel, ok := l.(*ast.SelectorExpr)
			if !ok || sel.Sel.Name != "SQL" {
				continue
			}
			if tv, ok := p.info.Types[sel.X]; !ok || !isDBOp(tv.Type) {
				continue
			}
			switch {
			case x.Tok != token.ASSIGN && x.Tok != token.DEFINE:
				// `op.SQL += …`: what the statement was before is not this site's.
				out = append(out, handOver{node: x, why: "a DBOp's SQL changed in place (" + x.Tok.String() + ")"})
			case len(x.Rhs) != len(x.Lhs):
				out = append(out, handOver{node: x, why: "a DBOp's SQL assigned from a call with several results"})
			default:
				out = append(out, handOver{node: x, sql: x.Rhs[i]})
			}
		}
		return out
	}
	return nil
}

// ---------------------------------------------------------------------------
// Sinks
// ---------------------------------------------------------------------------

// findSinks returns the oramahost functions that hand one of their string
// parameters to the host as SQL, unchanged, with that parameter's index.
func findSinks(oh *pkg) map[*types.Func]int {
	sinks := map[*types.Func]int{}
	type fnDecl struct {
		fn   *types.Func
		body *ast.BlockStmt
	}
	var all []fnDecl
	for _, f := range oh.files {
		for _, d := range f.Decls {
			if fd, ok := d.(*ast.FuncDecl); ok && fd.Body != nil {
				if fn, ok := oh.info.Defs[fd.Name].(*types.Func); ok {
					all = append(all, fnDecl{fn, fd.Body})
				}
			}
		}
	}
	for changed := true; changed; {
		changed = false
		for _, d := range all {
			if _, done := sinks[d.fn]; done {
				continue
			}
			params := d.fn.Type().(*types.Signature).Params()
			for i := 0; i < params.Len(); i++ {
				v := params.At(i)
				if !isString(v.Type()) {
					continue
				}
				found := false
				ast.Inspect(d.body, func(n ast.Node) bool {
					for _, h := range handOvers(oh, n, sinks) {
						if id, ok := unparen(h.sql).(*ast.Ident); ok && h.sql != nil && oh.info.Uses[id] == v {
							found = true
						}
					}
					return !found
				})
				if found {
					sinks[d.fn] = i
					changed = true
					break
				}
			}
		}
	}
	return sinks
}

// ---------------------------------------------------------------------------
// The index: what every variable is given, and where
// ---------------------------------------------------------------------------

// fact: a condition that holds wherever a statement or assignment runs — an
// enclosing `if` (want true for its body, false for its else), or an earlier
// `if` in the same list that leaves it (want false).
type fact struct {
	pkg  *pkg
	cond ast.Expr
	want bool
}

type assignment struct {
	rhs      ast.Expr // the value; nil for a declaration without one
	pkg      *pkg
	idx      int  // result index when rhs is a call yielding several results
	tup      bool // rhs is a call yielding several results
	plus     bool // `+=`
	other    bool // any other operator: not followed
	decl     bool // a declaration without a value
	spec     bool // a declaration with one
	path     []string
	rangeOf  ast.Expr // `for _, v := range X`: v is each element of X
	rangeKey bool     // the key of a range: not followed
	facts    []fact
	// Where it sits: its function, the statement of that function's body it is
	// in, and whether only `if`s and blocks lie between — so that, with its
	// conditions known true, it is certain to run once that statement does.
	fn       *ast.FuncDecl
	top      int
	straight bool
	// The conditions on it from inside that statement — those before it in
	// the function hold for every later statement alike.
	inner []fact
	// The innermost loop it is in, within its function, that loop's counter,
	// and the conditions on it from inside the loop.
	loop    ast.Node
	loopKey *types.Var
	local   []fact
	pos     token.Pos
}

type elemAssign struct {
	pkg   *pkg
	key   ast.Expr
	rhs   ast.Expr
	facts []fact
}

// factsOf: what holds where the innermost node of `stack` runs, within its
// function.
func factsOf(p *pkg, stack []ast.Node) []fact {
	var out []fact
	start := 0
	for i := range stack {
		switch stack[i].(type) {
		case *ast.FuncDecl, *ast.FuncLit:
			start = i
		}
	}
	for i := start; i+1 < len(stack); i++ {
		child := stack[i+1]
		switch x := stack[i].(type) {
		case *ast.IfStmt:
			if child == x.Body {
				out = append(out, fact{p, x.Cond, true})
			} else if child == x.Else {
				out = append(out, fact{p, x.Cond, false})
			}
		case *ast.BlockStmt:
			out = append(out, leavesBefore(p, x.List, child)...)
		case *ast.CaseClause:
			out = append(out, leavesBefore(p, x.Body, child)...)
		}
	}
	return out
}

// placeOf: the function a node sits in, the index of the statement of its body
// it is in, whether only `if`s and blocks lie between, and the conditions on
// it from inside that statement.
func placeOf(p *pkg, stack []ast.Node) (*ast.FuncDecl, int, bool, []fact) {
	for i := len(stack) - 1; i >= 0; i-- {
		if _, ok := stack[i].(*ast.FuncLit); ok {
			return nil, -1, false, nil
		}
		fd, ok := stack[i].(*ast.FuncDecl)
		if !ok {
			continue
		}
		if i+2 >= len(stack) || stack[i+1] != fd.Body {
			return nil, -1, false, nil
		}
		top := -1
		for j, st := range fd.Body.List {
			if st == stack[i+2] {
				top = j
			}
		}
		straight := true
		for _, n := range stack[i+2 : len(stack)-1] {
			switch n.(type) {
			case *ast.IfStmt, *ast.BlockStmt:
			default:
				straight = false
			}
		}
		return fd, top, straight, factsOf(p, stack[i+2:])
	}
	return nil, -1, false, nil
}

// loopOf: the innermost loop a node is in, within its function; the loop's
// counter (a range key, or `i` of `for i := 0; …; i++`); and the conditions on
// the node from inside the loop.
func loopOf(p *pkg, stack []ast.Node) (ast.Node, *types.Var, []fact) {
	for i := len(stack) - 2; i >= 0; i-- {
		switch x := stack[i].(type) {
		case *ast.FuncDecl, *ast.FuncLit:
			return nil, nil, nil
		case *ast.RangeStmt:
			// A counter from 0 only over a slice, an array or a string: a map's
			// key is not.
			var key *types.Var
			if tv, ok := p.info.Types[x.X]; ok && tv.Type != nil && x.Key != nil {
				switch tv.Type.Underlying().(type) {
				case *types.Slice, *types.Array, *types.Basic:
					key = varOf(p.info, x.Key)
				}
			}
			return x, key, factsOf(p, stack[i:])
		case *ast.ForStmt:
			var key *types.Var
			if as, ok := x.Init.(*ast.AssignStmt); ok && as.Tok == token.DEFINE && len(as.Lhs) == 1 {
				if inc, ok := x.Post.(*ast.IncDecStmt); ok && inc.Tok == token.INC && varOf(p.info, inc.X) == varOf(p.info, as.Lhs[0]) {
					if tv, ok := p.info.Types[as.Rhs[0]]; ok && tv.Value != nil && tv.Value.ExactString() == "0" {
						key = varOf(p.info, as.Lhs[0])
					}
				}
			}
			return x, key, factsOf(p, stack[i:])
		}
	}
	return nil, nil, nil
}

// leavesBefore: the `if c { …; return }` statements before child in list —
// past them, c is false.
func leavesBefore(p *pkg, list []ast.Stmt, child ast.Node) []fact {
	var out []fact
	for _, s := range list {
		if s == child {
			break
		}
		x, ok := s.(*ast.IfStmt)
		if !ok || x.Init != nil || x.Else != nil {
			continue
		}
		if terminates(x.Body, p.info) {
			out = append(out, fact{p, x.Cond, false})
		}
	}
	return out
}

// isRef: a value of this type shares what it points at with every copy.
func isRef(t types.Type) bool {
	switch t.Underlying().(type) {
	case *types.Pointer, *types.Slice, *types.Map, *types.Chan, *types.Interface, *types.Signature:
		return true
	}
	return false
}

// carriesRef: a value of this type, copied, still shares something.
func carriesRef(t types.Type, seen map[types.Type]bool) bool {
	if isRef(t) {
		return true
	}
	if seen[t] {
		return false
	}
	seen[t] = true
	switch u := t.Underlying().(type) {
	case *types.Struct:
		for i := 0; i < u.NumFields(); i++ {
			if carriesRef(u.Field(i).Type(), seen) {
				return true
			}
		}
	case *types.Array:
		return carriesRef(u.Elem(), seen)
	}
	return false
}

// typeAt: the type of field path `path` of a value of type t.
func typeAt(t types.Type, path []string) types.Type {
	for _, name := range path {
		if pt, ok := t.Underlying().(*types.Pointer); ok {
			t = pt.Elem()
		}
		st, ok := t.Underlying().(*types.Struct)
		if !ok {
			return nil
		}
		var next types.Type
		for i := 0; i < st.NumFields(); i++ {
			if st.Field(i).Name() == name {
				next = st.Field(i).Type()
			}
		}
		if next == nil {
			return nil
		}
		t = next
	}
	return t
}

// throughRef: reading `path` of a value of type t passes through — or ends
// at — something shared. Unknown is shared.
func throughRef(t types.Type, path []string) bool {
	for i := 0; i <= len(path); i++ {
		at := typeAt(t, path[:i])
		if at == nil || isRef(at) {
			return true
		}
	}
	return false
}

type edge struct {
	param *types.Var
	path  []string
}

// sharing: what an expression that carries a reference — a variable or a field
// of one — is used for, from where it stands. Where nothing else comes to share
// it (read, ranged over, written by index or by field, appended to and stored
// back, joined, compared, returned) it is "free"; handed to a parameter of a
// function in the tree it is an edge, held to the same rule there (see
// sharedThroughParams); anywhere else — a copy, a slice of it, a call outside
// the tree, a literal holding it — code the reader does not follow may change
// what it points at, through another name.
func (ev *evaluator) sharing(info *types.Info, e ast.Expr, v *types.Var, path []string, stack []ast.Node) {
	if len(stack) < 2 {
		ev.alias(v, path)
		return
	}
	parent := stack[len(stack)-2]
	switch x := parent.(type) {
	case *ast.ParenExpr:
		return // its own context is the paren's: rare, and read only
	case *ast.AssignStmt:
		for _, l := range x.Lhs {
			if l == e {
				return
			}
		}
	case *ast.SelectorExpr:
		if x.X != e {
			break
		}
		sel, ok := info.Selections[x]
		if !ok {
			break
		}
		if sel.Kind() == types.FieldVal {
			return // the field is judged where it is used
		}
		if sel.Kind() == types.MethodVal && len(stack) >= 3 {
			if call, ok := stack[len(stack)-3].(*ast.CallExpr); ok && call.Fun == ast.Expr(x) {
				if fn, ok := sel.Obj().(*types.Func); ok {
					if r := fn.Type().(*types.Signature).Recv(); r != nil {
						ev.passedTo[v] = append(ev.passedTo[v], edge{r, path})
						return
					}
				}
			}
		}
	case *ast.IndexExpr:
		if x.X == e {
			return
		}
	case *ast.StarExpr:
		return // a read through it: a write through it is an escape (index)
	case *ast.UnaryExpr:
		return // `&`: an escape (index)
	case *ast.RangeStmt:
		if x.X == e {
			return
		}
	case *ast.BinaryExpr:
		return
	case *ast.ReturnStmt:
		// Free only for a local of the very function returning it, which reads
		// it no more; anything else — a package variable, a parameter, a
		// closure's captured variable, a part of a list — goes on to the caller
		// under another name.
		if path == nil && !ev.params[v] && ownLocal(stack, v) {
			return
		}
	case *ast.CallExpr:
		if x.Fun == e {
			return // a function value called: read, not shared
		}
		switch builtinName(info, x) {
		case "len", "cap", "panic":
			return
		case "copy":
			if len(x.Args) == 2 && x.Args[1] == e {
				return
			}
		case "append":
			if len(x.Args) > 0 && x.Args[0] == e {
				// Stored back into itself: `v = append(v, …)`.
				if len(stack) >= 3 {
					if as, ok := stack[len(stack)-3].(*ast.AssignStmt); ok {
						for i, r := range as.Rhs {
							if r == ast.Expr(x) && i < len(as.Lhs) {
								lv, lp := fieldPath(info, as.Lhs[i])
								if lv == v && strings.Join(lp, ".") == strings.Join(path, ".") {
									return
								}
							}
						}
					}
				}
				break
			}
			if x.Ellipsis.IsValid() && x.Args[len(x.Args)-1] == e {
				return // spread into another list: its elements are read
			}
		default:
			if pkgFunc(info, x) == "strings.Join" && len(x.Args) > 0 && x.Args[0] == e {
				return
			}
			if tv, ok := info.Types[x.Fun]; ok && tv.IsType() {
				// string(b) copies; a conversion to anything that holds a
				// reference (a named list, an interface, an array pointer)
				// keeps sharing it.
				if !carriesRef(tv.Type, map[types.Type]bool{}) {
					return
				}
				break
			}
			if fn := calleeFunc(info, x); fn != nil {
				sig := fn.Type().(*types.Signature)
				for i, a := range x.Args {
					if a != e {
						continue
					}
					n := sig.Params().Len()
					if i < n && !(sig.Variadic() && i == n-1 && !x.Ellipsis.IsValid()) {
						ev.passedTo[v] = append(ev.passedTo[v], edge{sig.Params().At(i), path})
						return
					}
				}
			}
		}
	}
	ev.alias(v, path)
}

// partOf: an element `x[k]` or a dereference `*x` of a variable (or a field
// of one): that variable, and the path of the part — `[]` for an element.
func partOf(info *types.Info, e ast.Expr) (*types.Var, []string, bool) {
	switch x := unparen(e).(type) {
	case *ast.IndexExpr:
		if tv, ok := info.Types[x.X]; !ok || tv.Type == nil {
			return nil, nil, false
		} else if _, isStr := tv.Type.Underlying().(*types.Basic); isStr {
			return nil, nil, false
		}
		v, path := fieldPath(info, x.X)
		if v == nil {
			if v = rootVar(info, x.X); v == nil {
				return nil, nil, false
			}
			path = nil
		}
		return v, append(append([]string(nil), path...), "[]"), true
	case *ast.StarExpr:
		v, path := fieldPath(info, x.X)
		if v == nil {
			if v = rootVar(info, x.X); v == nil {
				return nil, nil, false
			}
			path = nil
		}
		return v, path, true
	}
	return nil, nil, false
}

// givenToVar: e is the value a variable is given — `p := list[0]`, `var p =
// *x` — which the index records as a name for that part (see derived).
func givenToVar(stack []ast.Node, e ast.Expr) bool {
	if len(stack) < 2 {
		return false
	}
	switch x := stack[len(stack)-2].(type) {
	case *ast.AssignStmt:
		for i, r := range x.Rhs {
			if r == e && (x.Tok == token.DEFINE || x.Tok == token.ASSIGN) {
				if _, ok := x.Lhs[i].(*ast.Ident); ok && len(x.Lhs) == len(x.Rhs) {
					return true
				}
			}
		}
	case *ast.ValueSpec:
		for _, r := range x.Values {
			if r == e && len(x.Values) == len(x.Names) {
				return true
			}
		}
	}
	return false
}

// ownLocal: v is declared in the innermost function on the stack.
func ownLocal(stack []ast.Node, v *types.Var) bool {
	for i := len(stack) - 1; i >= 0; i-- {
		var body *ast.BlockStmt
		switch f := stack[i].(type) {
		case *ast.FuncDecl:
			body = f.Body
		case *ast.FuncLit:
			body = f.Body
		default:
			continue
		}
		return body != nil && body.Pos() <= v.Pos() && v.Pos() <= body.End()
	}
	return false
}

// nameFor: v is given a part of another variable — an element, what a pointer
// points at — that carries a reference: what is written through v is written
// there (see sharedThroughParams).
func (ev *evaluator) nameFor(info *types.Info, v *types.Var, rhs ast.Expr) {
	if !carriesRef(v.Type(), map[types.Type]bool{}) {
		return
	}
	if root, path, ok := partOf(info, rhs); ok {
		ev.derived[v] = append(ev.derived[v], edge{root, path})
	}
}

func (ev *evaluator) alias(v *types.Var, path []string) {
	ev.aliased[v] = append(ev.aliased[v], append([]string(nil), path...))
}

// blocked: a read of `path` of v reaches something another name may have
// changed.
func (ev *evaluator) blocked(v *types.Var, path []string) bool {
	for _, q := range ev.aliased[v] {
		if isPrefix(path, q) {
			if rest := q[len(path):]; len(rest) >= 2 && rest[0] == "[]" {
				continue // a part of an element: judged where the element is read (itemShared)
			}
			return true // a container of what is shared
		}
		if isPrefix(q, path) {
			if t := typeAt(v.Type(), q); t == nil || throughRef(t, path[len(q):]) {
				return true
			}
		}
	}
	return false
}

// itemShared: the parts of each element of the list at `path` of v that are
// shared — carried by the items it yields, so a read of an item that reaches
// one is refused there.
func (ev *evaluator) itemShared(v *types.Var, path []string) [][]string {
	var out [][]string
	for _, q := range ev.aliased[v] {
		if isPrefix(path, q) {
			if rest := q[len(path):]; len(rest) >= 2 && rest[0] == "[]" {
				out = append(out, rest[1:])
			}
		}
	}
	return out
}

// throughElemRef: a read of `path` of an element passes through — or ends at
// — a reference the element holds. A list, map or pointer inside an element
// can be shared by copies of the list the reader does not follow (a spread, a
// copy, a returned name), so it is not read: SQL is kept in plain values.
func throughElemRef(el binding, path []string) bool {
	if !el.viaElem || el.expr == nil {
		return false
	}
	t := el.pkg.info.Types[unparen(el.expr)].Type
	if t == nil {
		return true
	}
	return throughRef(t, path)
}

// readBlocked: a read of `path` of a value meets one of its shared parts.
func readBlocked(shared [][]string, path []string) bool {
	for _, sp := range shared {
		if isPrefix(sp, path) || isPrefix(path, sp) {
			return true
		}
	}
	return false
}

func withShared(items []item, shared [][]string) []item {
	if len(shared) == 0 {
		return items
	}
	for i := range items {
		items[i].val.shared = append(append([][]string(nil), items[i].val.shared...), shared...)
	}
	return items
}

// sharedThroughParams: what is handed to a parameter is shared with what that
// function does with it — every path of it the function writes through a
// reference, writes by index, or shares on with something else is shared at
// the caller too. A function outside the tree shares all of it.
func (ev *evaluator) sharedThroughParams() {
	// What a name has that is shared: those paths of what it names are shared
	// too. A parameter of a function the reader cannot see shares all of it.
	sharedOf := func(v *types.Var, param bool) [][]string {
		if param {
			fn := ev.paramOf[v]
			if fn == nil || ev.funcBodies[fn].decl == nil || ev.funcBodies[fn].decl.Body == nil {
				return [][]string{nil}
			}
		}
		if ev.escapes[v] || len(ev.elemAssigns[v]) > 0 {
			return [][]string{nil}
		}
		out := append([][]string(nil), ev.aliased[v]...)
		for _, a := range ev.assigns[v] {
			if a.path != nil && throughRef(v.Type(), a.path[:len(a.path)-1]) {
				out = append(out, a.path[:len(a.path)-1]) // written through a reference
			}
		}
		return out
	}
	has := func(v *types.Var, path []string) bool {
		for _, q := range ev.aliased[v] {
			if len(q) == len(path) && strings.Join(q, ".") == strings.Join(path, ".") {
				return true
			}
		}
		return false
	}
	spread := func(from map[*types.Var][]edge, param bool, toParent bool) bool {
		changed := false
		for v, es := range from {
			for _, e := range es {
				// passedTo: v handed to e.param — what e.param shares, v shares.
				// derived: v names part e.path of e.param — what v shares, it shares.
				name, owner := e.param, v
				if toParent {
					name, owner = v, e.param
				}
				for _, q := range sharedOf(name, param) {
					full := append(append([]string(nil), e.path...), q...)
					if !has(owner, full) {
						ev.alias(owner, full)
						changed = true
					}
				}
			}
		}
		return changed
	}
	for changed := true; changed; {
		a := spread(ev.passedTo, true, false)
		b := spread(ev.derived, false, true)
		changed = a || b
	}
}

// ---------------------------------------------------------------------------
// Evaluation
// ---------------------------------------------------------------------------

// binding: an expression a value comes from, read in its own package under its
// own bindings. A nil expr is the zero value.
type binding struct {
	pkg  *pkg
	expr ast.Expr
	env  env
	// Text built up in a variable (see builtStrings).
	built *types.Var
	// Parts of this value shared with code not followed (an element of a list
	// written through another name); and, for a list, those of each element.
	shared     [][]string
	elemShared [][]string
	// An element of a list or a value of a map: what it holds behind a
	// reference of its own is not read (throughElemRef).
	viaElem bool
}

// item: one element of a list, and its key in a map.
type item struct {
	key *binding
	val binding
}

type env map[*types.Var]binding

// choice: a value that is one of a known set, tried one at a time — the same
// one wherever its root is read in the statement.
type choice struct {
	root    string
	options []binding
}

// dynamic: why a value is not known statically. param is set when the cause
// is a parameter no binding covers — the value is then known at each call.
type dynamic struct {
	expr      ast.Expr
	why       string
	param     *types.Var
	path      []string
	key       string // param and path, as a choice would name them
	split     *choice
	fromParam bool // a parameter whose calls are not followed: a closure's
}

func bad(e ast.Expr) *dynamic { return &dynamic{expr: e} }

func (d *dynamic) text() string {
	if d.why != "" {
		return d.why
	}
	return exprText(d.expr)
}

type funcBody struct {
	decl *ast.FuncDecl
	pkg  *pkg
}

type callOf struct {
	pkg    *pkg
	call   *ast.CallExpr
	inside *types.Func // the function the call sits in
}

type found struct {
	pkg       *pkg
	node      ast.Node
	sql       []string
	dyn       string
	fromParam bool
	marked    string
}

// pendingSite: a hand-over whose SQL waits on a parameter; evaluate takes the
// bindings of that parameter's function.
type pendingSite struct {
	evaluate func(e env) ([]string, *dynamic)
}

type busyKey struct {
	v    *types.Var
	path string
}

type evaluator struct {
	pkgs        []*pkg
	sinks       map[*types.Func]int
	assigns     map[*types.Var][]assignment
	elemAssigns map[*types.Var][]elemAssign
	declRest    map[*types.Var][]ast.Stmt
	escapes     map[*types.Var]bool       // address taken: values not all visible
	aliased     map[*types.Var][][]string // paths shared with code not followed
	passedTo    map[*types.Var][]edge
	derived     map[*types.Var][]edge // a name given a part of another variable
	params      map[*types.Var]bool
	paramOf     map[*types.Var]*types.Func // a FuncDecl's parameter or receiver → that function
	funcBodies  map[*types.Func]funcBody
	callers     map[*types.Func][]callOf
	busy        map[interface{}]bool
	overrides   map[string]binding
	found       []found
	pending     map[*types.Func][]pendingSite
	markers     map[*ast.File]map[int]string
	usedMarkers map[string]bool
	nesting     int
	gotos       map[*ast.FuncDecl]bool
	pointerOnly bool
}

func newEvaluator(pkgs []*pkg) *evaluator {
	ev := &evaluator{
		pkgs:        pkgs,
		assigns:     map[*types.Var][]assignment{},
		elemAssigns: map[*types.Var][]elemAssign{},
		declRest:    map[*types.Var][]ast.Stmt{},
		escapes:     map[*types.Var]bool{},
		aliased:     map[*types.Var][][]string{},
		passedTo:    map[*types.Var][]edge{},
		derived:     map[*types.Var][]edge{},
		params:      map[*types.Var]bool{},
		paramOf:     map[*types.Var]*types.Func{},
		funcBodies:  map[*types.Func]funcBody{},
		callers:     map[*types.Func][]callOf{},
		busy:        map[interface{}]bool{},
		overrides:   map[string]binding{},
		pending:     map[*types.Func][]pendingSite{},
		markers:     map[*ast.File]map[int]string{},
		usedMarkers: map[string]bool{},
		gotos:       map[*ast.FuncDecl]bool{},
	}
	for _, p := range pkgs {
		ev.index(p)
	}
	ev.sharedThroughParams()
	return ev
}

func (ev *evaluator) index(p *pkg) {
	info := p.info
	for _, f := range p.files {
		for _, d := range f.Decls {
			fd, ok := d.(*ast.FuncDecl)
			if !ok {
				continue
			}
			fn, ok := info.Defs[fd.Name].(*types.Func)
			if !ok {
				continue
			}
			ev.funcBodies[fn] = funcBody{fd, p}
			sig := fn.Type().(*types.Signature)
			for i := 0; i < sig.Params().Len(); i++ {
				ev.paramOf[sig.Params().At(i)] = fn
			}
			if r := sig.Recv(); r != nil {
				ev.paramOf[r] = fn
				ev.params[r] = true
			}
			if fd.Body == nil {
				continue
			}
			ast.Inspect(fd.Body, func(n ast.Node) bool {
				if call, ok := n.(*ast.CallExpr); ok {
					if callee := calleeFunc(info, call); callee != nil {
						ev.callers[callee] = append(ev.callers[callee], callOf{p, call, fn})
					}
				}
				return true
			})
		}
		var stack []ast.Node
		ast.Inspect(f, func(n ast.Node) bool {
			if n == nil {
				stack = stack[:len(stack)-1]
				return true
			}
			stack = append(stack, n)
			switch x := n.(type) {
			case *ast.FuncType:
				// A parameter's value comes from its callers.
				for _, fl := range []*ast.FieldList{x.Params, x.Results} {
					if fl == nil {
						continue
					}
					for _, field := range fl.List {
						for _, name := range field.Names {
							if v, ok := info.Defs[name].(*types.Var); ok {
								ev.params[v] = true
							}
						}
					}
				}
			case *ast.BlockStmt:
				for i, st := range x.List {
					ds, ok := st.(*ast.DeclStmt)
					if !ok {
						continue
					}
					gd, ok := ds.Decl.(*ast.GenDecl)
					if !ok || gd.Tok != token.VAR {
						continue
					}
					for _, spec := range gd.Specs {
						vs := spec.(*ast.ValueSpec)
						if len(vs.Values) != 0 {
							continue
						}
						for _, name := range vs.Names {
							if v, ok := info.Defs[name].(*types.Var); ok {
								ev.declRest[v] = x.List[i+1:]
							}
						}
					}
				}
			case *ast.AssignStmt:
				facts := factsOf(p, stack)
				fd, top, straight, inner := placeOf(p, stack)
				loop, loopKey, local := loopOf(p, stack)
				for i, l := range x.Lhs {
					var rhs ast.Expr
					idx, tup := 0, false
					if len(x.Rhs) == len(x.Lhs) {
						rhs = x.Rhs[i]
					} else if len(x.Rhs) == 1 {
						rhs, idx, tup = x.Rhs[0], i, true
					}
					known := x.Tok == token.ASSIGN || x.Tok == token.DEFINE || x.Tok == token.ADD_ASSIGN
					switch lx := unparen(l).(type) {
					case *ast.Ident:
						if v := varOf(info, lx); v != nil && rhs != nil && !tup {
							ev.nameFor(info, v, rhs)
						}
						if v := varOf(info, lx); v != nil {
							ev.assigns[v] = append(ev.assigns[v], assignment{rhs: rhs, pkg: p, idx: idx, tup: tup,
								plus: x.Tok == token.ADD_ASSIGN, other: !known, facts: facts, fn: fd, top: top, straight: straight, inner: inner,
								loop: loop, loopKey: loopKey, local: local, pos: x.Pos()})
						}
					case *ast.IndexExpr:
						if v := varOf(info, lx.X); v != nil && x.Tok == token.ASSIGN && !tup {
							ev.elemAssigns[v] = append(ev.elemAssigns[v], elemAssign{p, lx.Index, rhs, facts})
						} else if r := rootVar(info, lx); r != nil {
							ev.escapes[r] = true
						}
					case *ast.StarExpr:
						if r := rootVar(info, lx.X); r != nil {
							ev.escapes[r] = true
						}
					case *ast.SelectorExpr:
						if v, path := fieldPath(info, lx); v != nil {
							ev.assigns[v] = append(ev.assigns[v], assignment{rhs: rhs, pkg: p, idx: idx, tup: tup,
								path: path, other: x.Tok != token.ASSIGN, facts: facts, fn: fd, top: top, straight: straight, inner: inner})
						} else if r := rootVar(info, lx); r != nil {
							ev.escapes[r] = true
						}
					}
				}
			case *ast.RangeStmt:
				facts := factsOf(p, stack)
				if v := varOf(info, x.Key); x.Key != nil && v != nil {
					ev.assigns[v] = append(ev.assigns[v], assignment{pkg: p, rangeKey: true, facts: facts})
				}
				if v := varOf(info, x.Value); x.Value != nil && v != nil {
					ev.assigns[v] = append(ev.assigns[v], assignment{pkg: p, rangeOf: x.X, facts: facts})
					// The value is each element: a name for it, like `p := list[i]`.
					if carriesRef(v.Type(), map[types.Type]bool{}) {
						if root, path := fieldPath(info, x.X); root != nil {
							ev.derived[v] = append(ev.derived[v], edge{root, append(append([]string(nil), path...), "[]")})
						} else if root := rootVar(info, x.X); root != nil {
							ev.derived[v] = append(ev.derived[v], edge{root, []string{"[]"}})
						}
					}
				}
			case *ast.ValueSpec:
				facts := factsOf(p, stack)
				fd, top, straight, inner := placeOf(p, stack)
				for i, name := range x.Names {
					v, ok := info.Defs[name].(*types.Var)
					if !ok {
						continue
					}
					a := assignment{pkg: p, facts: facts, fn: fd, top: top, straight: straight, inner: inner}
					if len(x.Values) == len(x.Names) {
						ev.nameFor(info, v, x.Values[i])
					}
					switch {
					case len(x.Values) == len(x.Names):
						a.rhs, a.spec = x.Values[i], true
					case len(x.Values) == 1:
						a.rhs, a.idx, a.tup, a.spec = x.Values[0], i, true, true
					default:
						a.decl = true
					}
					ev.assigns[v] = append(ev.assigns[v], a)
				}
			case *ast.UnaryExpr:
				if x.Op == token.AND {
					if r := rootVar(info, x.X); r != nil {
						ev.escapes[r] = true
					}
				}
			case *ast.SliceExpr:
				// Slicing an array takes its address: the slice writes into it.
				if tv, ok := info.Types[x.X]; ok && tv.Type != nil {
					if _, isArr := tv.Type.Underlying().(*types.Array); isArr {
						if r := rootVar(info, x.X); r != nil {
							ev.escapes[r] = true
						}
					}
				}
			case *ast.CallExpr:
				// delete and clear change a map (or list) in place, under any name.
				if n := builtinName(info, x); (n == "delete" || n == "clear") && len(x.Args) > 0 {
					if r := rootVar(info, x.Args[0]); r != nil {
						ev.escapes[r] = true
					}
				}
			case *ast.SelectorExpr:
				// A method with a pointer receiver, called on an addressable
				// value, takes its address.
				if sel, ok := info.Selections[x]; ok && sel.Kind() == types.MethodVal {
					if sig, ok := sel.Obj().Type().(*types.Signature); ok && sig.Recv() != nil {
						_, ptrRecv := sig.Recv().Type().(*types.Pointer)
						_, ptrX := info.Types[x.X].Type.(*types.Pointer)
						if ptrRecv && !ptrX {
							if r := rootVar(info, x.X); r != nil {
								ev.escapes[r] = true
							}
						}
					}
				}
			case *ast.Ident:
				if v, ok := info.Uses[x].(*types.Var); ok && carriesRef(v.Type(), map[types.Type]bool{}) {
					ev.sharing(info, x, v, nil, stack)
				}
			}
			if sel, ok := n.(*ast.SelectorExpr); ok {
				if s, ok := info.Selections[sel]; ok && s.Kind() == types.FieldVal &&
					carriesRef(s.Type(), map[types.Type]bool{}) {
					if v, path := fieldPath(info, sel); v != nil {
						ev.sharing(info, sel, v, path, stack)
					}
				}
			}
			// An element of a list or map, or what a pointer points at, that
			// carries a reference: shared like the list it is part of.
			if e, ok := n.(ast.Expr); ok {
				if v, path, ok := partOf(info, e); ok {
					if tv, ok := info.Types[e]; ok && tv.Type != nil && carriesRef(tv.Type, map[types.Type]bool{}) {
						if !givenToVar(stack, e) {
							ev.sharing(info, e, v, path, stack)
						}
					}
				}
			}
			return true
		})
	}
}

func local(v *types.Var) bool {
	return v.Parent() != nil && v.Pkg() != nil && v.Parent() != v.Pkg().Scope()
}

// immutable: a package-level variable given its value once, where it is
// declared, and never changed, shared or addressed after.
func (ev *evaluator) immutable(v *types.Var) bool {
	as := ev.assigns[v]
	return len(as) == 1 && as[0].spec && !as[0].tup && len(ev.elemAssigns[v]) == 0 &&
		!ev.escapes[v] && len(ev.aliased[v]) == 0
}

func (ev *evaluator) envFor(v *types.Var, b env) env {
	if local(v) {
		return b
	}
	return nil
}

func rootKey(v *types.Var, path []string) string {
	return fmt.Sprintf("%p:%s", v, strings.Join(path, "."))
}

// choiceKey names a value tried one at a time: the variable, the field, and
// the call it is read in — a helper's local in two calls of one statement is
// two values, never one choice made for both.
func (ev *evaluator) choiceKey(v *types.Var, path []string, b env) string {
	return rootKey(v, path) + "@" + envSig(ev.envFor(v, b))
}

// envSig: a binding context, the same each time the same call is evaluated.
func envSig(b env) string {
	if len(b) == 0 {
		return ""
	}
	parts := make([]string, 0, len(b))
	for v, bd := range b {
		pos := token.NoPos
		if bd.expr != nil {
			pos = bd.expr.Pos()
		}
		parts = append(parts, fmt.Sprintf("%p=%d(%s)", v, pos, envSig(bd.env)))
	}
	sort.Strings(parts)
	return strings.Join(parts, ";")
}

// ruledOut: one of the facts is false under these bindings.
func (ev *evaluator) ruledOut(facts []fact, b env) bool {
	for _, f := range facts {
		if val, known := ev.boolOf(f.pkg, f.cond, b); known && val != f.want {
			return true
		}
	}
	return false
}

// values: the expressions `e` at field path `path` can come from — its leaves,
// through variables, fields, calls and bindings.
func (ev *evaluator) values(p *pkg, e ast.Expr, path []string, b env) ([]binding, *dynamic) {
	if e == nil {
		return []binding{{pkg: p, env: b}}, nil
	}
	ev.nesting++
	defer func() { ev.nesting-- }()
	if ev.nesting > maxNesting {
		return nil, bad(e)
	}
	e = unparen(e)
	leaf := []binding{{pkg: p, expr: e, env: b}}
	if tv, ok := p.info.Types[e]; ok && tv.Value != nil {
		if len(path) == 0 {
			return leaf, nil
		}
		return nil, bad(e)
	}
	switch x := e.(type) {
	case *ast.UnaryExpr:
		if x.Op == token.AND {
			return ev.values(p, x.X, path, b)
		}
	case *ast.StarExpr:
		return nil, &dynamic{expr: e, why: "read through a pointer (" + exprText(e) + "): SQL is never read through one"}
	case *ast.CompositeLit:
		if len(path) == 0 {
			return leaf, nil
		}
		return ev.field(p, x, path, b)
	case *ast.SelectorExpr:
		if sel, ok := p.info.Selections[x]; ok {
			if sel.Kind() == types.FieldVal && sel.Indirect() {
				return nil, &dynamic{expr: e, why: "read through a pointer (" + exprText(e) + "): SQL is never read through one"}
			}
			names := fieldNames(sel)
			if sel.Kind() != types.FieldVal || names == nil {
				return nil, bad(e)
			}
			return ev.values(p, x.X, append(names, path...), b)
		}
		if v, ok := p.info.Uses[x.Sel].(*types.Var); ok {
			return ev.varValues(p, v, e, path, b)
		}
		return nil, bad(e)
	case *ast.Ident:
		switch o := p.info.Uses[x].(type) {
		case *types.Var:
			return ev.varValues(p, o, e, path, b)
		case *types.Nil:
			if len(path) == 0 {
				return leaf, nil
			}
		}
		return nil, bad(e)
	case *ast.CallExpr:
		if fn := calleeFunc(p.info, x); fn != nil {
			if body, ok := ev.funcBodies[fn]; ok && body.decl.Body != nil {
				r, d := ev.results(fn, 0, path, ev.bindArgs(fn, x, p, b))
				if d != nil && d.expr == nil && d.why == "" && d.param == nil && d.split == nil {
					return nil, bad(x)
				}
				return r, d
			}
		}
		if len(path) == 0 {
			return leaf, nil
		}
		return nil, bad(e)
	case *ast.IndexExpr:
		return ev.indexed(p, x, path, b)
	}
	if len(path) == 0 {
		return leaf, nil
	}
	return nil, bad(e)
}

// field: field `path[0]` of a struct literal, then the rest of the path.
func (ev *evaluator) field(p *pkg, lit *ast.CompositeLit, path []string, b env) ([]binding, *dynamic) {
	t := p.info.Types[lit].Type
	if pt, ok := t.(*types.Pointer); ok {
		t = pt.Elem()
	}
	st, ok := t.Underlying().(*types.Struct)
	if !ok {
		return nil, bad(lit)
	}
	for i, el := range lit.Elts {
		if kv, ok := el.(*ast.KeyValueExpr); ok {
			if k, ok := kv.Key.(*ast.Ident); ok && k.Name == path[0] {
				return ev.values(p, kv.Value, path[1:], b)
			}
			continue
		}
		if i < st.NumFields() && st.Field(i).Name() == path[0] {
			return ev.values(p, el, path[1:], b)
		}
	}
	return []binding{{pkg: p, env: b}}, nil // not written: its zero value
}

func (ev *evaluator) varValues(p *pkg, v *types.Var, at ast.Expr, path []string, b env) ([]binding, *dynamic) {
	// Whether a pointer is nil is the variable's own value: what it points at
	// being shared does not change it (nilness asks only that).
	_, isPtr := v.Type().Underlying().(*types.Pointer)
	if ev.escapes[v] || (ev.blocked(v, path) && !(ev.pointerOnly && isPtr && len(path) == 0)) {
		return nil, bad(at)
	}
	if isList(v.Type()) && len(path) == 0 {
		return []binding{{pkg: p, expr: at, env: b}}, nil // its elements are read by elems
	}
	out, d := ev.varLeaves(p, v, at, path, b)
	if d != nil {
		return nil, d
	}
	// A list read at a field path: its elements carry what of them is shared.
	if sub := ev.itemShared(v, path); len(sub) > 0 {
		for i := range out {
			out[i].elemShared = append(out[i].elemShared, sub...)
		}
	}
	return out, nil
}

func (ev *evaluator) varLeaves(p *pkg, v *types.Var, at ast.Expr, path []string, b env) ([]binding, *dynamic) {
	if bound, ok := b[v]; ok {
		if readBlocked(bound.shared, path) {
			return nil, bad(at)
		}
		out, d := ev.values(bound.pkg, bound.expr, path, bound.env)
		if d != nil {
			return nil, d
		}
		if len(ev.assigns[v]) == 0 {
			return out, nil
		}
		// A parameter its own function gives another value: that one too.
		more, d := ev.assigned(p, v, at, path, b)
		if d != nil {
			return nil, d
		}
		return append(out, more...), nil
	}
	for i := len(path); i >= 0; i-- {
		if o, ok := ev.overrides[ev.choiceKey(v, path[:i], b)]; ok {
			if readBlocked(o.shared, path[i:]) || (o.viaElem && throughElemRef(o, path[i:])) {
				return nil, bad(at)
			}
			return ev.values(o.pkg, o.expr, path[i:], o.env)
		}
	}
	if ev.params[v] {
		if ev.paramOf[v] == nil {
			return nil, &dynamic{expr: at, fromParam: true,
				why: "a closure's parameter (" + exprText(at) + "): the calls made through the closure are not followed"}
		}
		return nil, &dynamic{expr: at, param: v, path: path, key: ev.choiceKey(v, path, b)}
	}
	return ev.assigned(p, v, at, path, b)
}

// assigned: every value a variable (local, or package-level and never
// changed) is given, at `path`.
func (ev *evaluator) assigned(p *pkg, v *types.Var, at ast.Expr, path []string, b env) ([]binding, *dynamic) {
	if !local(v) && !ev.immutable(v) {
		return nil, bad(at)
	}
	key := busyKey{v, strings.Join(path, ".")}
	if ev.busy[key] {
		return nil, bad(at)
	}
	ev.busy[key] = true
	defer delete(ev.busy, key)
	vb := ev.envFor(v, b)
	if opts, ok := ev.wholeValues(v, vb); ok && len(opts) > 1 {
		// A struct or a pointer given several values: one at a time, so its
		// fields — and whether it is nil — stay those of one value.
		return nil, &dynamic{expr: at, split: &choice{root: ev.choiceKey(v, nil, b), options: opts}}
	}
	if len(path) == 0 && ev.isBuilt(v) {
		return []binding{{pkg: p, expr: at, env: b, built: v}}, nil
	}
	var out []binding
	for _, a := range ev.assigns[v] {
		if ev.ruledOut(a.facts, vb) {
			continue
		}
		switch {
		case a.other || a.rangeKey:
			return nil, bad(at)
		case a.rangeOf != nil:
			if len(ev.assigns[v]) != 1 {
				return nil, bad(at)
			}
			items, d := ev.elems(a.pkg, a.rangeOf, vb)
			if d != nil {
				return nil, d
			}
			opts := make([]binding, 0, len(items))
			for _, it := range items {
				opts = append(opts, it.val)
			}
			if len(opts) == 0 {
				return nil, bad(at)
			}
			return nil, &dynamic{expr: at, split: &choice{root: ev.choiceKey(v, nil, b), options: opts}}
		case a.decl:
			if ev.assignedFirst(v, a) || ev.overwritten(v, a, path, p, at, vb) {
				continue
			}
			out = append(out, binding{pkg: a.pkg, env: vb})
		case a.path != nil:
			switch {
			case isPrefix(a.path, path):
				r, d := ev.values(a.pkg, a.rhs, path[len(a.path):], vb)
				if d != nil {
					return nil, d
				}
				out = append(out, r...)
			case isPrefix(path, a.path):
				return nil, bad(at) // read whole, with a field of it written
			}
		case a.plus:
			return nil, bad(at)
		case a.tup:
			call, ok := unparen(a.rhs).(*ast.CallExpr)
			if !ok {
				return nil, bad(at)
			}
			fn := calleeFunc(a.pkg.info, call)
			if fn == nil {
				return nil, bad(at)
			}
			r, d := ev.results(fn, a.idx, path, ev.bindArgs(fn, call, a.pkg, vb))
			if d != nil {
				if d.expr == nil && d.why == "" && d.param == nil && d.split == nil {
					return nil, bad(at)
				}
				return nil, d
			}
			out = append(out, r...)
		default:
			if ev.overwritten(v, a, path, p, at, vb) {
				continue
			}
			r, d := ev.values(a.pkg, a.rhs, path, vb)
			if d != nil {
				return nil, d
			}
			out = append(out, r...)
		}
	}
	if len(out) == 0 {
		return nil, bad(at)
	}
	if len(out) > maxCandidates {
		return nil, bad(at)
	}
	return out, nil
}

// wholeValues: the values a struct or pointer variable is given, each whole —
// none of its fields written on their own, no several-result call. ok=false
// when it is not such a variable.
func (ev *evaluator) wholeValues(v *types.Var, vb env) ([]binding, bool) {
	switch v.Type().Underlying().(type) {
	case *types.Struct, *types.Pointer:
	default:
		return nil, false
	}
	var out []binding
	for _, a := range ev.assigns[v] {
		if a.path != nil || a.tup || a.plus || a.other || a.rangeOf != nil || a.rangeKey {
			return nil, false
		}
		if ev.ruledOut(a.facts, vb) {
			continue
		}
		if a.decl {
			if ev.assignedFirst(v, a) {
				continue
			}
			out = append(out, binding{pkg: a.pkg, env: vb})
			continue
		}
		out = append(out, binding{pkg: a.pkg, expr: a.rhs, env: vb})
	}
	return out, true
}

// overwritten: the field `path` of what whole assignment w gave v is written
// again before v is read at `at` — by an assignment of that field in a later
// statement of the same function, before the one `at` is in, with nothing but
// `if`s between it and that statement, and every condition on it known true.
// What w gave that field then never reaches the read.
func (ev *evaluator) overwritten(v *types.Var, w assignment, path []string, p *pkg, at ast.Expr, vb env) bool {
	if len(path) == 0 || w.fn == nil || w.top < 0 || ev.hasGoto(w.fn) {
		return false
	}
	readTop := -1
	for i, st := range w.fn.Body.List {
		if st.Pos() <= at.Pos() && at.End() <= st.End() {
			readTop = i
		}
	}
	if readTop < 0 || p.info != w.pkg.info {
		return false
	}
	for _, a := range ev.assigns[v] {
		if a.path == nil || !isPrefix(a.path, path) || a.other || a.tup || !a.straight ||
			a.fn != w.fn || a.top <= w.top || a.top >= readTop {
			continue
		}
		certain := true
		for _, f := range a.inner {
			if val, known := ev.boolOf(f.pkg, f.cond, vb); !known || val != f.want {
				certain = false
			}
		}
		if certain {
			return true
		}
	}
	return false
}

// assignedFirst: every path from v's declaration assigns it before reading it
// — so its zero value is never read.
func (ev *evaluator) assignedFirst(v *types.Var, decl assignment) bool {
	rest, ok := ev.declRest[v]
	if !ok || decl.fn == nil || ev.hasGoto(decl.fn) {
		return false
	}
	info := decl.pkg.info
	for _, s := range rest {
		if assignsWhole(s, v, info) {
			return true
		}
		if mentions(s, v, info) {
			return false
		}
		if terminates(s, info) {
			return true
		}
	}
	return false
}

func assignsWhole(s ast.Stmt, v *types.Var, info *types.Info) bool {
	switch x := s.(type) {
	case *ast.AssignStmt:
		if x.Tok != token.ASSIGN {
			return false
		}
		hit := false
		for _, l := range x.Lhs {
			if id, ok := unparen(l).(*ast.Ident); ok && info.Uses[id] == v {
				hit = true
			}
		}
		if !hit {
			return false
		}
		for _, r := range x.Rhs {
			if mentions(r, v, info) {
				return false
			}
		}
		return true
	case *ast.BlockStmt:
		return blockAssigns(x.List, v, info)
	case *ast.IfStmt:
		if x.Else == nil || mentions(x.Init, v, info) || mentions(x.Cond, v, info) {
			return false
		}
		if !blockAssigns(x.Body.List, v, info) {
			return false
		}
		switch el := x.Else.(type) {
		case *ast.BlockStmt:
			return blockAssigns(el.List, v, info)
		case *ast.IfStmt:
			return assignsWhole(el, v, info)
		}
	case *ast.SwitchStmt:
		if mentions(x.Init, v, info) || mentions(x.Tag, v, info) {
			return false
		}
		hasDefault := false
		for _, c := range x.Body.List {
			cc := c.(*ast.CaseClause)
			if cc.List == nil {
				hasDefault = true
			}
			for _, e := range cc.List {
				if mentions(e, v, info) {
					return false
				}
			}
			if !blockAssigns(cc.Body, v, info) {
				return false
			}
		}
		return hasDefault
	}
	return false
}

// blockAssigns: a branch's statements assign v, or leave, before reading it.
func blockAssigns(stmts []ast.Stmt, v *types.Var, info *types.Info) bool {
	for _, s := range stmts {
		if hasBranch(s) {
			return false
		}
		if assignsWhole(s, v, info) {
			return true
		}
		if mentions(s, v, info) {
			return false
		}
		if terminates(s, info) {
			return true
		}
	}
	return false
}

// bindArgs: fn's parameters (and receiver) bound to the arguments of `call`,
// read in the caller's package under its bindings.
func (ev *evaluator) bindArgs(fn *types.Func, call *ast.CallExpr, p *pkg, b env) env {
	sig := fn.Type().(*types.Signature)
	out := env{}
	for i := 0; i < sig.Params().Len() && i < len(call.Args); i++ {
		if sig.Variadic() && i == sig.Params().Len()-1 {
			break
		}
		out[sig.Params().At(i)] = binding{pkg: p, expr: call.Args[i], env: b}
	}
	if r := sig.Recv(); r != nil {
		if sel, ok := unparen(call.Fun).(*ast.SelectorExpr); ok {
			// A method promoted from an embedded field has that field for its
			// receiver, not sel.X: left unbound, and so not read.
			if s, ok := p.info.Selections[sel]; ok && s.Kind() == types.MethodVal && len(s.Index()) == 1 {
				out[r] = binding{pkg: p, expr: sel.X, env: b}
			}
		}
	}
	return out
}

// results: the leaves result `idx` of `fn` can take, at `path`, over every
// return that can be reached under the bindings. A *dynamic with nothing set
// means the function's results could not be read at all.
func (ev *evaluator) results(fn *types.Func, idx int, path []string, b env) ([]binding, *dynamic) {
	body, ok := ev.funcBodies[fn]
	if !ok || body.decl.Body == nil || ev.busy[fn] {
		return nil, &dynamic{}
	}
	ev.busy[fn] = true
	defer delete(ev.busy, fn)
	// A named result can be set without a return naming it — by a deferred
	// closure, say — so a function that assigns one is not read.
	res := fn.Type().(*types.Signature).Results()
	for i := 0; i < res.Len(); i++ {
		if len(ev.assigns[res.At(i)]) > 0 || ev.escapes[res.At(i)] {
			return nil, &dynamic{}
		}
	}
	rets, _ := ev.returnsIn(body.decl.Body.List, body.pkg, b)
	if len(rets) == 0 {
		return nil, &dynamic{}
	}
	var out []binding
	for _, r := range rets {
		if idx >= len(r.Results) {
			return nil, &dynamic{}
		}
		v, d := ev.values(body.pkg, r.Results[idx], path, b)
		if d != nil {
			return nil, d
		}
		out = append(out, v...)
	}
	if len(out) > maxCandidates {
		return nil, &dynamic{}
	}
	return out, nil
}

// returnsIn: the returns in a list of statements that can be reached, and
// whether every path through it returns. An `if` whose condition is known
// under the bindings takes only its branch.
func (ev *evaluator) returnsIn(stmts []ast.Stmt, p *pkg, b env) ([]*ast.ReturnStmt, bool) {
	var out []*ast.ReturnStmt
	for _, s := range stmts {
		switch x := s.(type) {
		case *ast.ReturnStmt:
			return append(out, x), true
		case *ast.BlockStmt:
			r, ends := ev.returnsIn(x.List, p, b)
			out = append(out, r...)
			if ends {
				return out, true
			}
		case *ast.IfStmt:
			if x.Init != nil {
				out = append(out, allReturns(x)...)
				continue
			}
			val, known := ev.boolOf(p, x.Cond, b)
			ends := true
			if !known || val {
				r, e := ev.returnsIn(x.Body.List, p, b)
				out = append(out, r...)
				ends = ends && e
			}
			if !known || !val {
				switch el := x.Else.(type) {
				case nil:
					ends = false
				case *ast.BlockStmt:
					r, e := ev.returnsIn(el.List, p, b)
					out = append(out, r...)
					ends = ends && e
				case *ast.IfStmt:
					r, e := ev.returnsIn([]ast.Stmt{el}, p, b)
					out = append(out, r...)
					ends = ends && e
				}
			}
			if ends {
				return out, true
			}
		default:
			out = append(out, allReturns(s)...)
		}
	}
	return out, false
}

func allReturns(n ast.Node) []*ast.ReturnStmt {
	var out []*ast.ReturnStmt
	ast.Inspect(n, func(m ast.Node) bool {
		switch x := m.(type) {
		case *ast.FuncLit:
			return false
		case *ast.ReturnStmt:
			out = append(out, x)
		}
		return true
	})
	return out
}

// boolOf: a condition's value, when it is known under the bindings.
func (ev *evaluator) boolOf(p *pkg, e ast.Expr, b env) (bool, bool) {
	e = unparen(e)
	if tv, ok := p.info.Types[e]; ok && tv.Value != nil {
		if tv.Value.Kind() == constant.Bool {
			return constant.BoolVal(tv.Value), true
		}
		return false, false
	}
	switch x := e.(type) {
	case *ast.UnaryExpr:
		if x.Op == token.NOT {
			v, known := ev.boolOf(p, x.X, b)
			return !v, known
		}
	case *ast.BinaryExpr:
		switch x.Op {
		case token.LAND, token.LOR:
			l, lk := ev.boolOf(p, x.X, b)
			r, rk := ev.boolOf(p, x.Y, b)
			short := x.Op == token.LOR // the value that decides alone
			if (lk && l == short) || (rk && r == short) {
				return short, true
			}
			if lk && rk {
				return !short, true
			}
		case token.EQL, token.NEQ:
			lt, rt := p.info.Types[x.X].Type, p.info.Types[x.Y].Type
			if lt == nil || rt == nil {
				return false, false
			}
			var eq, known bool
			switch {
			case isNilExpr(p, x.Y) || isNilExpr(p, x.X):
				other := x.X
				if isNilExpr(p, x.X) {
					other = x.Y
				}
				eq, known = ev.nilness(p, other, b)
			case isString(lt) && isString(rt):
				ls, ld := ev.strings(p, x.X, b)
				rs, rd := ev.strings(p, x.Y, b)
				if ld == nil && rd == nil && len(ls) == 1 && len(rs) == 1 {
					eq, known = ls[0] == rs[0], true
				}
			default:
				if lb, ok := lt.Underlying().(*types.Basic); ok && lb.Info()&types.IsBoolean != 0 {
					l, lk := ev.boolOf(p, x.X, b)
					r, rk := ev.boolOf(p, x.Y, b)
					eq, known = l == r, lk && rk
				}
			}
			if known {
				return eq == (x.Op == token.EQL), true
			}
		}
	case *ast.Ident, *ast.SelectorExpr:
		leaves, d := ev.values(p, e, nil, b)
		if d != nil || len(leaves) == 0 {
			return false, false
		}
		var first, set bool
		for _, l := range leaves {
			if l.expr == nil || l.built != nil {
				return false, false
			}
			v, known := ev.boolOf(l.pkg, l.expr, l.env)
			if !known || (set && v != first) {
				return false, false
			}
			first, set = v, true
		}
		return first, set
	}
	return false, false
}

func isNilExpr(p *pkg, e ast.Expr) bool {
	id, ok := unparen(e).(*ast.Ident)
	if !ok {
		return false
	}
	_, isNil := p.info.Uses[id].(*types.Nil)
	return isNil
}

// nilness: whether a pointer is nil, when every value it can take says the
// same — `nil` itself, or the address of a value.
func (ev *evaluator) nilness(p *pkg, e ast.Expr, b env) (isNil bool, known bool) {
	if _, ok := p.info.Types[e].Type.Underlying().(*types.Pointer); !ok {
		return false, false
	}
	ev.pointerOnly = true
	leaves, d := ev.values(p, e, nil, b)
	ev.pointerOnly = false
	if d != nil || len(leaves) == 0 {
		return false, false
	}
	var first, set bool
	for _, l := range leaves {
		var n bool
		switch x := unparen(l.expr).(type) {
		case nil:
			n = true // the zero value
		case *ast.Ident:
			if !isNilExpr(l.pkg, x) {
				return false, false
			}
			n = true
		case *ast.UnaryExpr:
			if x.Op != token.AND {
				return false, false
			}
			n = false
		case *ast.CompositeLit:
			n = false // the address of a literal, read through
		default:
			return false, false
		}
		if set && n != first {
			return false, false
		}
		first, set = n, true
	}
	return first, set
}

// elems: the items a list expression can hold — each an element, whose own
// references are not read (throughElemRef).
func (ev *evaluator) elems(p *pkg, e ast.Expr, b env) ([]item, *dynamic) {
	items, d := ev.elemsRaw(p, e, b)
	for i := range items {
		items[i].val.viaElem = true
	}
	return items, d
}

func (ev *evaluator) elemsRaw(p *pkg, e ast.Expr, b env) ([]item, *dynamic) {
	if e == nil {
		return nil, nil
	}
	e = unparen(e)
	switch x := e.(type) {
	case *ast.Ident:
		switch o := p.info.Uses[x].(type) {
		case *types.Nil:
			return nil, nil
		case *types.Var:
			return ev.elemsOfVar(p, o, x, b)
		}
		return nil, bad(e)
	case *ast.CompositeLit:
		out := make([]item, 0, len(x.Elts))
		for _, el := range x.Elts {
			if kv, ok := el.(*ast.KeyValueExpr); ok {
				k := binding{pkg: p, expr: kv.Key, env: b}
				out = append(out, item{key: &k, val: binding{pkg: p, expr: kv.Value, env: b}})
				continue
			}
			out = append(out, item{val: binding{pkg: p, expr: el, env: b}})
		}
		return out, nil
	case *ast.SliceExpr:
		return ev.elems(p, x.X, b)
	case *ast.CallExpr:
		switch builtinName(p.info, x) {
		case "make":
			return nil, nil
		case "append":
			if len(x.Args) == 0 {
				return nil, bad(e)
			}
			out, d := ev.elems(p, x.Args[0], b)
			if d != nil {
				return nil, d
			}
			return ev.appended(p, x, out, b)
		}
	}
	leaves, d := ev.values(p, e, nil, b)
	if d != nil {
		return nil, d
	}
	var out []item
	for _, l := range leaves {
		if l.expr == nil {
			continue // a zero list holds nothing
		}
		if l.expr == e {
			return nil, bad(e)
		}
		if readBlocked(l.shared, nil) {
			return nil, bad(e)
		}
		r, d := ev.elems(l.pkg, l.expr, l.env)
		if d != nil {
			return nil, d
		}
		out = append(out, withShared(r, l.elemShared)...)
	}
	return out, nil
}

// appended: what `append(_, …)` adds to the items before it.
func (ev *evaluator) appended(p *pkg, call *ast.CallExpr, out []item, b env) ([]item, *dynamic) {
	if call.Ellipsis.IsValid() {
		more, d := ev.elems(p, call.Args[len(call.Args)-1], b)
		if d != nil {
			return nil, d
		}
		return append(out, more...), nil
	}
	for _, a := range call.Args[1:] {
		out = append(out, item{val: binding{pkg: p, expr: a, env: b}})
	}
	return out, nil
}

func (ev *evaluator) elemsOfVar(p *pkg, v *types.Var, at ast.Expr, b env) ([]item, *dynamic) {
	if ev.escapes[v] || ev.blocked(v, nil) {
		return nil, bad(at)
	}
	items, d := ev.elemsOfVarRaw(p, v, at, b)
	if d != nil {
		return nil, d
	}
	return withShared(items, ev.itemShared(v, nil)), nil
}

func (ev *evaluator) elemsOfVarRaw(p *pkg, v *types.Var, at ast.Expr, b env) ([]item, *dynamic) {
	if bound, ok := b[v]; ok {
		out, d := ev.elems(bound.pkg, bound.expr, bound.env)
		if d != nil {
			return nil, d
		}
		more, d := ev.ownElems(p, v, at, b, true)
		if d != nil {
			return nil, d
		}
		return append(out, more...), nil
	}
	if o, ok := ev.overrides[ev.choiceKey(v, nil, b)]; ok {
		if o.viaElem {
			return nil, &dynamic{expr: at, why: "a list held in a list (" + exprText(at) + "): not read"}
		}
		return ev.elems(o.pkg, o.expr, o.env)
	}
	if ev.params[v] {
		if ev.paramOf[v] == nil {
			return nil, &dynamic{expr: at, fromParam: true,
				why: "a closure's parameter (" + exprText(at) + "): the calls made through the closure are not followed"}
		}
		return nil, &dynamic{expr: at, param: v}
	}
	if !local(v) && !ev.immutable(v) {
		return nil, bad(at)
	}
	return ev.ownElems(p, v, at, b, false)
}

// ownElems: the items a list variable is given by its own assignments.
func (ev *evaluator) ownElems(p *pkg, v *types.Var, at ast.Expr, b env, isParam bool) ([]item, *dynamic) {
	key := busyKey{v, "[]"}
	if ev.busy[key] {
		return nil, bad(at)
	}
	ev.busy[key] = true
	defer delete(ev.busy, key)
	vb := ev.envFor(v, b)
	var out []item
	for _, a := range ev.assigns[v] {
		if ev.ruledOut(a.facts, vb) {
			continue
		}
		switch {
		case a.other || a.plus || a.rangeKey || a.rangeOf != nil || a.path != nil:
			return nil, bad(at)
		case a.decl:
			continue
		case a.tup:
			call, ok := unparen(a.rhs).(*ast.CallExpr)
			if !ok {
				return nil, bad(at)
			}
			fn := calleeFunc(a.pkg.info, call)
			if fn == nil {
				return nil, bad(at)
			}
			leaves, d := ev.results(fn, a.idx, nil, ev.bindArgs(fn, call, a.pkg, vb))
			if d != nil {
				if d.expr == nil && d.why == "" && d.param == nil && d.split == nil {
					return nil, bad(at)
				}
				return nil, d
			}
			for _, l := range leaves {
				r, d := ev.elems(l.pkg, l.expr, l.env)
				if d != nil {
					return nil, d
				}
				out = append(out, r...)
			}
		default:
			if call, ok := unparen(a.rhs).(*ast.CallExpr); ok && builtinName(a.pkg.info, call) == "append" &&
				len(call.Args) > 0 && varOf(a.pkg.info, call.Args[0]) == v {
				r, d := ev.appended(a.pkg, call, nil, vb)
				if d != nil {
					return nil, d
				}
				out = append(out, r...)
				continue
			}
			if isParam {
				return nil, bad(at) // a parameter replaced: not followed
			}
			r, d := ev.elems(a.pkg, a.rhs, vb)
			if d != nil {
				return nil, d
			}
			out = append(out, r...)
		}
	}
	for _, ea := range ev.elemAssigns[v] {
		if ev.ruledOut(ea.facts, vb) {
			continue
		}
		k := binding{pkg: ea.pkg, expr: ea.key, env: vb}
		out = append(out, item{key: &k, val: binding{pkg: ea.pkg, expr: ea.rhs, env: vb}})
	}
	return out, nil
}

// indexed: `m[k]` — the entry of a map of known entries. A key not known here
// is each of the map's keys, tried one at a time.
func (ev *evaluator) indexed(p *pkg, x *ast.IndexExpr, path []string, b env) ([]binding, *dynamic) {
	t := p.info.Types[x.X].Type
	if t == nil {
		return nil, bad(x)
	}
	if _, isMap := t.Underlying().(*types.Map); !isMap {
		return nil, bad(x)
	}
	items, d := ev.elems(p, x.X, b)
	if d != nil {
		return nil, d
	}
	// A key not known here — a parameter's — is known at each call, where one
	// the map does not hold is reported, never spelled as an entry it is not.
	keys, kd := ev.strings(p, x.Index, b)
	if kd != nil {
		return nil, kd
	}
	var out []binding
	for _, it := range items {
		if it.key == nil {
			return nil, bad(x)
		}
		ks, d := ev.strings(it.key.pkg, it.key.expr, it.key.env)
		if d != nil {
			return nil, bad(x)
		}
		for _, k := range ks {
			if contains(keys, k) {
				if readBlocked(it.val.shared, path) || throughElemRef(it.val, path) {
					return nil, bad(x)
				}
				r, d := ev.values(it.val.pkg, it.val.expr, path, it.val.env)
				if d != nil {
					return nil, d
				}
				out = append(out, r...)
				break
			}
		}
	}
	if len(out) == 0 {
		return nil, bad(x) // a key the map does not hold
	}
	return out, nil
}

func contains(list []string, s string) bool {
	for _, x := range list {
		if x == s {
			return true
		}
	}
	return false
}

// strings: every spelling a string expression can take, or why not.
func (ev *evaluator) strings(p *pkg, e ast.Expr, b env) ([]string, *dynamic) {
	leaves, d := ev.values(p, e, nil, b)
	if d != nil {
		return nil, d
	}
	var out []string
	for _, l := range leaves {
		s, d := ev.leafStrings(l)
		if d != nil {
			return nil, d
		}
		out = append(out, s...)
	}
	out = dedupe(out)
	if len(out) > maxCandidates {
		return nil, bad(e)
	}
	return out, nil
}

func (ev *evaluator) leafStrings(l binding) ([]string, *dynamic) {
	if l.built != nil {
		return ev.builtStrings(l.pkg, l.built, l.expr, l.env)
	}
	if l.expr == nil {
		return []string{""}, nil
	}
	p, e := l.pkg, unparen(l.expr)
	if tv, ok := p.info.Types[e]; ok && tv.Value != nil {
		switch tv.Value.Kind() {
		case constant.String:
			return []string{constant.StringVal(tv.Value)}, nil
		case constant.Int:
			return []string{tv.Value.ExactString()}, nil
		}
		return nil, bad(e)
	}
	switch x := e.(type) {
	case *ast.BinaryExpr:
		if x.Op != token.ADD {
			return nil, bad(e)
		}
		ls, d := ev.strings(p, x.X, l.env)
		if d != nil {
			return nil, d
		}
		rs, d := ev.strings(p, x.Y, l.env)
		if d != nil {
			return nil, d
		}
		return cross(ls, rs, e)
	case *ast.CallExpr:
		return ev.callStrings(p, x, l.env)
	case *ast.SliceExpr:
		k, ok := trimOf(p.info, x)
		if !ok {
			return nil, bad(e)
		}
		sp, d := ev.strings(p, x.X, l.env)
		if d != nil {
			return nil, d
		}
		return trimmed(sp, k, e)
	}
	return nil, bad(e)
}

// trimOf: `s[:len(s)-k]`, a constant k — the one cut the reader follows.
func trimOf(info *types.Info, x *ast.SliceExpr) (int, bool) {
	if x.Low != nil || x.Max != nil || x.Slice3 || x.High == nil {
		return 0, false
	}
	sub, ok := unparen(x.High).(*ast.BinaryExpr)
	if !ok || sub.Op != token.SUB {
		return 0, false
	}
	call, ok := unparen(sub.X).(*ast.CallExpr)
	if !ok || builtinName(info, call) != "len" || len(call.Args) != 1 {
		return 0, false
	}
	if a, b := varOf(info, call.Args[0]), varOf(info, x.X); a == nil || a != b {
		return 0, false
	}
	tv, ok := info.Types[unparen(sub.Y)]
	if !ok || tv.Value == nil || tv.Value.Kind() != constant.Int {
		return 0, false
	}
	k, exact := constant.Int64Val(tv.Value)
	if !exact || k < 0 {
		return 0, false
	}
	return int(k), true
}

func trimmed(sp []string, k int, at ast.Expr) ([]string, *dynamic) {
	if len(sp) == 1 && sp[0] == ValuesMarker {
		return nil, bad(at)
	}
	out := make([]string, 0, len(sp))
	for _, s := range sp {
		if len(s) < k {
			return nil, bad(at)
		}
		out = append(out, s[:len(s)-k])
	}
	return valuesOrSpelled(dedupe(out)), nil
}

// A list of bound values, well formed: `?`, separated by commas.
var wellFormedValues = regexp.MustCompile(`^\s*\?(\s*,\s*\?)*\s*$`)

// valuesOrSpelled: spellings that are all well-formed lists of bound values
// become the marker — the caller renders it to the width it fills; anything
// else stays spelled, so a stray separator is prepared as it is.
func valuesOrSpelled(sp []string) []string {
	if len(sp) == 0 {
		return sp
	}
	for _, s := range sp {
		if !wellFormedValues.MatchString(s) {
			return sp
		}
	}
	return []string{ValuesMarker}
}

// maxNesting bounds how deep one evaluation may go: past it, the value is not
// known — never a crash, never a guess.
const maxNesting = 400

func (ev *evaluator) callStrings(p *pkg, call *ast.CallExpr, b env) ([]string, *dynamic) {
	switch pkgFunc(p.info, call) {
	case "strconv.Itoa", "strconv.FormatInt", "strconv.FormatUint":
		return []string{"1"}, nil
	case "strings.Repeat":
		// Spelled repeated once and twice: a count the reader does not know.
		if len(call.Args) != 2 {
			return nil, bad(call)
		}
		one, d := ev.strings(p, call.Args[0], b)
		if d != nil {
			return nil, d
		}
		var out []string
		for _, s := range one {
			out = append(out, s, s+s)
		}
		return valuesOrSpelled(dedupe(out)), nil
	case "strings.Join":
		if len(call.Args) != 2 {
			return nil, bad(call)
		}
		return ev.joined(p, call.Args[0], call.Args[1], b, call)
	}
	// string(x): of a string, or of a byte list.
	if tv, ok := p.info.Types[call.Fun]; ok && tv.IsType() && len(call.Args) == 1 {
		at := p.info.Types[call.Args[0]].Type
		if at != nil && isBytes(at) {
			if v := varOf(p.info, call.Args[0]); v != nil {
				return ev.builtStrings(p, v, call.Args[0], b)
			}
			return nil, bad(call)
		}
		if at != nil && isString(at) {
			return ev.strings(p, call.Args[0], b)
		}
	}
	return nil, bad(call)
}

// joined: `strings.Join(list, sep)` — a list of bound values as the marker;
// any other list with each item alone and with its first item twice.
func (ev *evaluator) joined(p *pkg, list, sepExpr ast.Expr, b env, at ast.Expr) ([]string, *dynamic) {
	tv, ok := p.info.Types[unparen(sepExpr)]
	if !ok || tv.Value == nil || tv.Value.Kind() != constant.String {
		return nil, bad(at)
	}
	sep := constant.StringVal(tv.Value)
	if !listSeparator.MatchString(sep) {
		return nil, bad(at)
	}
	items, d := ev.elems(p, list, b)
	if d != nil {
		return nil, d
	}
	var spelled []string
	for _, it := range items {
		// An item a loop builds takes each value of the loop in turn: tried
		// here, item by item — a choice made for the whole statement would make
		// every item the same one, and one a filter skips, none.
		val := it.val
		if readBlocked(val.shared, nil) {
			return nil, bad(at)
		}
		s, d := ev.tryChoices(func() ([]string, *dynamic) { return ev.strings(val.pkg, val.expr, val.env) }, 0)
		if d != nil {
			return nil, d
		}
		spelled = append(spelled, s...)
	}
	spelled = dedupe(spelled)
	if len(spelled) == 0 {
		return []string{""}, nil
	}
	if strings.TrimSpace(sep) == "," {
		values := true
		for _, s := range spelled {
			values = values && wellFormedValues.MatchString(s)
		}
		if values {
			return []string{ValuesMarker}, nil
		}
	}
	out := append(spelled, spelled[0]+sep+spelled[0])
	if len(out) > maxCandidates {
		return nil, bad(at)
	}
	return out, nil
}

// isBuilt: a string added to with `+=`, or a byte list appended to itself —
// text a function builds up, read by builtStrings.
func (ev *evaluator) isBuilt(v *types.Var) bool {
	if !isString(v.Type()) && !isBytes(v.Type()) {
		return false
	}
	for _, a := range ev.assigns[v] {
		if a.plus {
			return true
		}
		if sl, ok := unparen(a.rhs).(*ast.SliceExpr); ok && a.rhs != nil && varOf(a.pkg.info, sl.X) == v {
			return true
		}
		if call, ok := unparen(a.rhs).(*ast.CallExpr); ok && a.rhs != nil && builtinName(a.pkg.info, call) == "append" &&
			len(call.Args) > 0 && varOf(a.pkg.info, call.Args[0]) == v {
			return true
		}
	}
	return false
}

// builtStrings: text built up in a variable — `+=` on a string, appends to a
// byte list — from its starting values. The additions are taken in the order
// they are written: once, outside a loop; inside one, as they stand after one
// pass and after two, an addition the loop's condition skips on its first
// pass (`if i > 0 { … ", " … }`) skipped on the first. A cut of its end,
// `s = s[:len(s)-k]`, is applied where it is certain to have run before the
// read. Every other shape is not known. How many passes the loop makes, and
// a loop that makes none, are not checked (see the header).
func (ev *evaluator) builtStrings(p *pkg, v *types.Var, at ast.Expr, b env) ([]string, *dynamic) {
	if ev.escapes[v] || ev.blocked(v, nil) || !local(v) || ev.params[v] || len(ev.elemAssigns[v]) > 0 {
		return nil, bad(at)
	}
	key := busyKey{v, "built"}
	if ev.busy[key] {
		return nil, bad(at)
	}
	ev.busy[key] = true
	defer delete(ev.busy, key)
	vb := ev.envFor(v, b)
	bytesVar := isBytes(v.Type())
	var base []string
	var ops, trims []assignment
	for _, a := range ev.assigns[v] {
		if a.other || a.tup || a.path != nil || a.rangeOf != nil || a.rangeKey {
			return nil, bad(at)
		}
		if a.decl {
			base = append(base, "")
			continue
		}
		rhs := unparen(a.rhs)
		if sl, ok := rhs.(*ast.SliceExpr); ok && varOf(a.pkg.info, sl.X) == v {
			trims = append(trims, a)
			continue
		}
		if a.plus {
			ops = append(ops, a)
			continue
		}
		if bytesVar {
			if call, ok := rhs.(*ast.CallExpr); ok {
				switch builtinName(a.pkg.info, call) {
				case "make":
					base = append(base, "")
					continue
				case "append":
					if len(call.Args) > 0 && varOf(a.pkg.info, call.Args[0]) == v {
						ops = append(ops, a)
						continue
					}
				}
			}
			if lit, ok := rhs.(*ast.CompositeLit); ok && len(lit.Elts) == 0 {
				base = append(base, "")
				continue
			}
			return nil, bad(at)
		}
		if mentions(rhs, v, a.pkg.info) {
			return nil, bad(at)
		}
		if ev.ruledOut(a.facts, vb) {
			continue
		}
		sp, d := ev.strings(a.pkg, a.rhs, vb)
		if d != nil {
			return nil, d
		}
		base = append(base, sp...)
	}
	if len(base) == 0 {
		return nil, bad(at)
	}
	sort.Slice(ops, func(i, j int) bool { return ops[i].pos < ops[j].pos })
	baseEmpty := true
	for _, s := range base {
		baseEmpty = baseEmpty && s == ""
	}
	var loop ast.Node
	for i, a := range ops {
		if i == 0 {
			loop = a.loop
		} else if a.loop != loop {
			return nil, bad(at) // additions in different loops: their interleaving is not followed
		}
	}
	if loop != nil && at.Pos() >= loop.Pos() && at.Pos() <= loop.End() {
		return nil, bad(at) // read while it is being built
	}
	// Every addition is in a statement of the function before the one the read
	// is in: an addition after the read, or one the reader cannot place, is not
	// one the read sees for certain.
	readTop := topOf(ops, p, at)
	type step struct {
		pieces      []string
		notFirst    bool
		maybe       bool
		ruledOutNow bool
	}
	// A condition every addition shares (`if … { continue }` at the top of the
	// loop) skips a whole pass: fewer passes, the same shapes.
	common := map[ast.Expr]bool{}
	for i, a := range ops {
		here := map[ast.Expr]bool{}
		for _, f := range a.local {
			if i == 0 || common[f.cond] {
				here[f.cond] = true
			}
		}
		common = here
	}
	var steps []step
	maybes := 0
	for _, a := range ops {
		st := step{}
		facts := a.local
		if loop == nil {
			facts = a.inner
			if a.fn == nil || readTop < 0 || a.top >= readTop || !a.straight || ev.hasGoto(a.fn) {
				st.maybe = true
			}
		} else if a.fn == nil || readTop < 0 || a.top >= readTop {
			return nil, bad(at)
		}
		for _, f := range facts {
			if loop != nil && common[f.cond] {
				continue
			}
			val, known := ev.boolOf(f.pkg, f.cond, vb)
			switch {
			case known && val == f.want:
			case known:
				st.ruledOutNow = true
			case loop != nil && f.want && notFirstPass(f.pkg.info, f.cond, v, a.loopKey, baseEmpty):
				st.notFirst = true
			default:
				st.maybe = true
			}
		}
		if st.ruledOutNow {
			continue
		}
		if st.maybe {
			if loop != nil {
				return nil, bad(at) // a condition per pass the reader cannot decide
			}
			maybes++
		}
		pieces, d := ev.addedBy(a, v, vb, bytesVar)
		if d != nil {
			return nil, d
		}
		st.pieces = pieces
		steps = append(steps, st)
	}
	if maybes > 3 {
		return nil, bad(at)
	}
	pass := func(first bool) ([]string, *dynamic) {
		out := []string{""}
		for _, st := range steps {
			if st.notFirst && first {
				continue
			}
			with, d := cross(out, st.pieces, at)
			if d != nil {
				return nil, d
			}
			if st.maybe {
				out = dedupe(append(out, with...))
			} else {
				out = with
			}
		}
		return out, nil
	}
	once, d := pass(true)
	if d != nil {
		return nil, d
	}
	out, d := cross(dedupe(base), once, at)
	if d != nil {
		return nil, d
	}
	if loop != nil {
		again, d := pass(false)
		if d != nil {
			return nil, d
		}
		twice, d := cross(out, again, at)
		if d != nil {
			return nil, d
		}
		out = dedupe(append(out, twice...))
	}
	switch len(trims) {
	case 0:
	case 1:
		t := trims[0]
		k, ok := trimOf(t.pkg.info, unparen(t.rhs).(*ast.SliceExpr))
		if !ok || t.loop != nil {
			return nil, bad(at)
		}
		cut, d := trimmed(out, k, at)
		if d != nil {
			return nil, d
		}
		if cut[0] == ValuesMarker {
			cut = nil
			for _, s := range out {
				cut = append(cut, s[:len(s)-k])
			}
		}
		if ev.certainBeforeRead(t, ops, p, at, vb) {
			out = cut
		} else {
			out = dedupe(append(out, cut...))
		}
	default:
		return nil, bad(at)
	}
	if len(out) > maxCandidates {
		return nil, bad(at)
	}
	return valuesOrSpelled(dedupe(out)), nil
}

// topOf: the statement of the function's body a read is in, when the read is
// in the function of the additions; -1 otherwise.
func topOf(ops []assignment, p *pkg, at ast.Expr) int {
	if len(ops) == 0 || ops[0].fn == nil || p.info != ops[0].pkg.info {
		return -1
	}
	for i, st := range ops[0].fn.Body.List {
		if st.Pos() <= at.Pos() && at.End() <= st.End() {
			return i
		}
	}
	return -1
}

// addedBy: the text one addition adds — the right side of `+=`, or the
// pieces of `append(b, …)`, each a byte or a string spread in.
func (ev *evaluator) addedBy(a assignment, v *types.Var, vb env, bytesVar bool) ([]string, *dynamic) {
	if !bytesVar {
		return ev.strings(a.pkg, a.rhs, vb)
	}
	call := unparen(a.rhs).(*ast.CallExpr)
	out := []string{""}
	for i, arg := range call.Args[1:] {
		var piece []string
		if tv, ok := a.pkg.info.Types[unparen(arg)]; ok && tv.Value != nil && tv.Value.Kind() == constant.Int {
			r, _ := constant.Int64Val(tv.Value)
			piece = []string{string(rune(r))}
		} else if i == len(call.Args)-2 && call.Ellipsis.IsValid() {
			t := a.pkg.info.Types[arg].Type
			if t == nil || !isString(t) {
				return nil, bad(arg)
			}
			sp, d := ev.strings(a.pkg, arg, vb)
			if d != nil {
				return nil, d
			}
			piece = sp
		} else {
			return nil, bad(arg)
		}
		next, d := cross(out, piece, arg)
		if d != nil {
			return nil, d
		}
		out = next
	}
	return out, nil
}

// notFirstPass: a condition false on a loop's first pass and true on every
// later one — `i > 0`, `i != 0` on a counter from 0, or text that starts
// empty being non-empty.
func notFirstPass(info *types.Info, cond ast.Expr, v, key *types.Var, baseEmpty bool) bool {
	x, ok := unparen(cond).(*ast.BinaryExpr)
	if !ok {
		return false
	}
	zero := func(e ast.Expr) bool {
		tv, ok := info.Types[unparen(e)]
		return ok && tv.Value != nil && (tv.Value.ExactString() == "0" || tv.Value.ExactString() == `""`)
	}
	counted := func(e ast.Expr) bool {
		if key != nil && varOf(info, e) == key {
			return true
		}
		// The text being non-empty says "not the first pass" only for text that
		// starts empty.
		if baseEmpty && varOf(info, e) == v {
			return true // v != ""
		}
		if call, ok := unparen(e).(*ast.CallExpr); ok && builtinName(info, call) == "len" && len(call.Args) == 1 {
			return baseEmpty && varOf(info, call.Args[0]) == v
		}
		return false
	}
	switch x.Op {
	case token.GTR, token.NEQ:
		return counted(x.X) && zero(x.Y)
	case token.LSS:
		return zero(x.X) && counted(x.Y)
	}
	return false
}

// certainBeforeRead: assignment t runs after every addition and before the
// read at `at`, on every path: a later statement of the same function, with
// only `if`s around it and every condition on it known true.
func (ev *evaluator) certainBeforeRead(t assignment, ops []assignment, p *pkg, at ast.Expr, vb env) bool {
	if t.fn == nil || !t.straight || p.info != t.pkg.info || ev.hasGoto(t.fn) {
		return false
	}
	for _, a := range ops {
		if a.fn != t.fn || a.top >= t.top {
			return false
		}
	}
	readTop := -1
	for i, st := range t.fn.Body.List {
		if st.Pos() <= at.Pos() && at.End() <= st.End() {
			readTop = i
		}
	}
	if readTop <= t.top {
		return false
	}
	for _, f := range t.inner {
		if val, known := ev.boolOf(f.pkg, f.cond, vb); !known || val != f.want {
			return false
		}
	}
	return true
}

// hasGoto: a function a goto can jump in — where "after" in the source is not
// "after" when it runs.
func (ev *evaluator) hasGoto(fd *ast.FuncDecl) bool {
	if g, ok := ev.gotos[fd]; ok {
		return g
	}
	found := false
	ast.Inspect(fd, func(n ast.Node) bool {
		if br, ok := n.(*ast.BranchStmt); ok && br.Tok == token.GOTO {
			found = true
		}
		return !found
	})
	ev.gotos[fd] = found
	return found
}

func cross(l, r []string, at ast.Expr) ([]string, *dynamic) {
	if len(l)*len(r) > maxCandidates {
		return nil, bad(at)
	}
	out := make([]string, 0, len(l)*len(r))
	for _, a := range l {
		for _, c := range r {
			out = append(out, a+c)
		}
	}
	return dedupe(out), nil
}

func dedupe(in []string) []string {
	seen := map[string]bool{}
	var out []string
	for _, s := range in {
		if !seen[s] {
			seen[s] = true
			out = append(out, s)
		}
	}
	return out
}

// tryChoices runs an evaluation, and for each value of a known set it asks
// for, runs it again with that value — the same one wherever it is read.
func (ev *evaluator) tryChoices(evaluate func() ([]string, *dynamic), depth int) ([]string, *dynamic) {
	sql, d := evaluate()
	if d == nil || d.split == nil {
		return sql, d
	}
	if _, taken := ev.overrides[d.split.root]; taken || depth >= maxChoices {
		return nil, bad(d.expr)
	}
	var out []string
	for _, o := range d.split.options {
		ev.overrides[d.split.root] = o
		s, dd := ev.tryChoices(evaluate, depth+1)
		delete(ev.overrides, d.split.root)
		if dd != nil {
			return nil, dd
		}
		out = append(out, s...)
	}
	out = dedupe(out)
	if len(out) > maxCandidates*4 {
		return nil, bad(d.expr)
	}
	return out, nil
}

// ---------------------------------------------------------------------------
// Sites
// ---------------------------------------------------------------------------

var markerRe = regexp.MustCompile(`sql-lint:\s*unchecked\s*[—-]\s*(\S.*)`)

func (ev *evaluator) markersOf(f *ast.File) map[int]string {
	if m, ok := ev.markers[f]; ok {
		return m
	}
	out := map[int]string{}
	ev.markers[f] = out
	for _, cg := range f.Comments {
		for _, c := range cg.List {
			if m := markerRe.FindStringSubmatch(c.Text); m != nil {
				out[fset.Position(c.Slash).Line] = m[1]
			}
		}
	}
	return out
}

func (ev *evaluator) fileOf(p *pkg, n ast.Node) *ast.File {
	for _, f := range p.files {
		if f.Pos() <= n.Pos() && n.Pos() <= f.End() {
			return f
		}
	}
	return nil
}

// markedAt: the marker on a node's lines or the line above, recorded as used.
func (ev *evaluator) markedAt(p *pkg, n ast.Node) string {
	f := ev.fileOf(p, n)
	if f == nil {
		return ""
	}
	markers := ev.markersOf(f)
	start, end := fset.Position(n.Pos()).Line, fset.Position(n.End()).Line
	for l := start - 1; l <= end; l++ {
		if m, ok := markers[l]; ok {
			ev.usedMarkers[fmt.Sprintf("%s:%d", fset.Position(f.Pos()).Filename, l)] = true
			return m
		}
	}
	return ""
}

// markerList: every marker in the tree, and whether a dynamic site used it.
func (ev *evaluator) markerList(root string) []marker {
	var out []marker
	for _, p := range ev.pkgs {
		for _, f := range p.files {
			name := fset.Position(f.Pos()).Filename
			rel, _ := filepath.Rel(filepath.Dir(root), name)
			for line, reason := range ev.markersOf(f) {
				out = append(out, marker{File: rel, Line: line, Reason: reason,
					Used: ev.usedMarkers[fmt.Sprintf("%s:%d", name, line)]})
			}
		}
	}
	sort.Slice(out, func(i, j int) bool {
		if out[i].File != out[j].File {
			return out[i].File < out[j].File
		}
		return out[i].Line < out[j].Line
	})
	return out
}

func exprText(e ast.Expr) string {
	if e == nil {
		return "an expression the reader could not follow"
	}
	var buf bytes.Buffer
	_ = printer.Fprint(&buf, fset, e)
	return buf.String()
}

// collectSites finds every hand-over, evaluates what it can, and keeps what
// waits on a parameter for that parameter's function.
func (ev *evaluator) collectSites() {
	for _, p := range ev.pkgs {
		for _, f := range p.files {
			// The function of every call: a sink named there is called, not used
			// as a value.
			called := map[ast.Node]bool{}
			ast.Inspect(f, func(n ast.Node) bool {
				if call, ok := n.(*ast.CallExpr); ok {
					fun := unparen(call.Fun)
					called[fun] = true
					if sel, ok := fun.(*ast.SelectorExpr); ok && !isMethodExpr(p.info, sel) {
						called[sel.Sel] = true
					}
				}
				return true
			})
			for _, d := range f.Decls {
				fd, ok := d.(*ast.FuncDecl)
				if !ok || fd.Body == nil {
					continue
				}
				fn, _ := p.info.Defs[fd.Name].(*types.Func)
				var own *types.Var
				if fn != nil {
					if idx, ok := ev.sinks[fn]; ok {
						own = fn.Type().(*types.Signature).Params().At(idx)
					}
				}
				stack := []ast.Node{fd}
				ast.Inspect(fd.Body, func(n ast.Node) bool {
					if n == nil {
						stack = stack[:len(stack)-1]
						return true
					}
					stack = append(stack, n)
					// A sink used as a value: the calls made through it are not
					// seen, so it is a site of its own that cannot be read.
					if id, ok := n.(*ast.Ident); ok && !called[id] {
						if sfn, ok := p.info.Uses[id].(*types.Func); ok {
							if _, isSink := ev.sinks[sfn]; isSink {
								ev.found = append(ev.found, found{pkg: p, node: id, fromParam: true,
									dyn: "a sink used as a value: " + sfn.Name(), marked: ev.markedAt(p, id)})
							}
						}
					}
					for _, h := range handOvers(p, n, ev.sinks) {
						if h.sql == nil {
							ev.found = append(ev.found, found{pkg: p, node: h.node, dyn: h.why, marked: ev.markedAt(p, h.node)})
							continue
						}
						if own != nil {
							if id, ok := unparen(h.sql).(*ast.Ident); ok && p.info.Uses[id] == own {
								continue // forwarding its own sink parameter
							}
						}
						sql, facts := h.sql, factsOf(p, stack)
						ev.consider(p, fn, h.node, func(b env) ([]string, *dynamic) {
							// A statement the code cannot build under these bindings is
							// not spelled.
							if ev.ruledOut(facts, b) {
								return []string{}, nil
							}
							return ev.strings(p, sql, b)
						})
					}
					return true
				})
			}
		}
	}
}

// consider evaluates a hand-over in function fn: known, dynamic, or waiting on
// one of fn's parameters.
func (ev *evaluator) consider(p *pkg, fn *types.Func, node ast.Node, evaluate func(env) ([]string, *dynamic)) {
	sql, d := ev.tryChoices(func() ([]string, *dynamic) { return evaluate(nil) }, 0)
	if d == nil {
		ev.found = append(ev.found, found{pkg: p, node: node, sql: nonNil(sql)})
		return
	}
	if d.param != nil && fn != nil && ev.paramOf[d.param] == fn && len(ev.callers[fn]) > 0 {
		ev.pending[fn] = append(ev.pending[fn], pendingSite{evaluate: evaluate})
		return
	}
	ev.found = append(ev.found, found{pkg: p, node: node, dyn: d.text(),
		fromParam: d.param != nil || d.fromParam, marked: ev.markedAt(p, node)})
}

func nonNil(s []string) []string {
	if s == nil {
		return []string{}
	}
	return s
}

// resolve turns every hand-over waiting on a parameter into a site at each call
// of its function, following parameters up to maxDepth callers. A marker
// counts only where it is written: one inside a shared helper would speak for
// every caller.
func (ev *evaluator) resolve(root string) []site {
	type work struct {
		fn    *types.Func
		ps    pendingSite
		depth int
	}
	var queue []work
	var pendingFns []*types.Func
	for fn := range ev.pending {
		pendingFns = append(pendingFns, fn)
	}
	// In a fixed order, so the output does not depend on map iteration.
	sort.Slice(pendingFns, func(i, j int) bool { return pendingFns[i].Pos() < pendingFns[j].Pos() })
	waiting := map[*types.Func]bool{}
	for _, fn := range pendingFns {
		waiting[fn] = true
		for _, s := range ev.pending[fn] {
			queue = append(queue, work{fn, s, 0})
		}
	}
	for len(queue) > 0 {
		w := queue[0]
		queue = queue[1:]
		for _, c := range ev.callers[w.fn] {
			fn, call, cp, inner := w.fn, c.call, c.pkg, w.ps.evaluate
			atCall := func(b env) ([]string, *dynamic) {
				return inner(ev.bindArgs(fn, call, cp, b))
			}
			sql, d := ev.tryChoices(func() ([]string, *dynamic) { return atCall(nil) }, 0)
			switch {
			case d == nil:
				ev.found = append(ev.found, found{pkg: c.pkg, node: c.call, sql: nonNil(sql)})
			case d.param != nil && ev.paramOf[d.param] == c.inside &&
				len(ev.callers[c.inside]) > 0 && w.depth < maxDepth:
				waiting[c.inside] = true
				queue = append(queue, work{c.inside, pendingSite{evaluate: atCall}, w.depth + 1})
			default:
				ev.found = append(ev.found, found{pkg: c.pkg, node: c.call, dyn: d.text(),
					fromParam: d.param != nil || d.fromParam, marked: ev.markedAt(c.pkg, c.call)})
			}
		}
	}
	ev.valueUses(waiting)
	ev.interfaceCalls(waiting)
	var out []site
	for _, f := range ev.found {
		start := fset.Position(f.node.Pos())
		end := fset.Position(f.node.End())
		rel, _ := filepath.Rel(filepath.Dir(root), start.Filename)
		s := site{File: rel, Line: start.Line, EndLine: end.Line, Module: f.pkg.module, SQL: f.sql, Unchecked: f.marked}
		s.Static = f.sql != nil
		if f.sql == nil {
			s.Dynamic = f.dyn
			s.FromParam = f.fromParam
		}
		out = append(out, s)
	}
	return out
}

// interfaceCalls: a method whose hand-over waits on a parameter, on a type
// that satisfies an interface naming that method — a call through the
// interface is not a call the reader sees, so the method is a site that cannot
// be read.
func (ev *evaluator) interfaceCalls(wanted map[*types.Func]bool) {
	var ifaces []*types.Interface
	seen := map[*types.Interface]bool{}
	for _, p := range ev.pkgs {
		for _, tv := range p.info.Types {
			if tv.Type == nil {
				continue
			}
			if it, ok := tv.Type.Underlying().(*types.Interface); ok && it.NumMethods() > 0 && !seen[it] {
				seen[it] = true
				ifaces = append(ifaces, it)
			}
		}
	}
	for fn := range wanted {
		sig := fn.Type().(*types.Signature)
		if sig.Recv() == nil {
			continue
		}
		recv := sig.Recv().Type()
		for _, it := range ifaces {
			named := false
			for i := 0; i < it.NumMethods(); i++ {
				named = named || it.Method(i).Name() == fn.Name()
			}
			if !named {
				continue
			}
			base := recv
			if pt, ok := base.(*types.Pointer); ok {
				base = pt.Elem()
			}
			if types.Implements(base, it) || types.Implements(types.NewPointer(base), it) {
				body := ev.funcBodies[fn]
				ev.found = append(ev.found, found{pkg: body.pkg, node: body.decl.Name, fromParam: true,
					dyn: "a method handing over SQL from its parameters, on a type an interface can call it through: " + fn.Name()})
				break
			}
		}
	}
}

// valueUses: a function whose hand-over waits on a parameter — directly or
// through a function it calls — used as a value rather than called: the calls
// made through that value are not seen, so each such use is a site that cannot
// be read, as for a sink.
func (ev *evaluator) valueUses(wanted map[*types.Func]bool) {
	if len(wanted) == 0 {
		return
	}
	for _, p := range ev.pkgs {
		for _, f := range p.files {
			called := map[ast.Node]bool{}
			ast.Inspect(f, func(n ast.Node) bool {
				if call, ok := n.(*ast.CallExpr); ok {
					fun := unparen(call.Fun)
					called[fun] = true
					if sel, ok := fun.(*ast.SelectorExpr); ok && !isMethodExpr(p.info, sel) {
						called[sel.Sel] = true
					}
				}
				return true
			})
			ast.Inspect(f, func(n ast.Node) bool {
				id, ok := n.(*ast.Ident)
				if !ok || called[id] {
					return true
				}
				if fn, ok := p.info.Uses[id].(*types.Func); ok && wanted[fn] {
					ev.found = append(ev.found, found{pkg: p, node: id, fromParam: true,
						dyn:    "a function handing over SQL from its parameters, used as a value: " + fn.Name(),
						marked: ev.markedAt(p, id)})
				}
				return true
			})
		}
	}
}
