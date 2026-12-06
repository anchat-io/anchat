package main

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// The module-shape rules, introvoprf's branch above all: the one
// shared module besides oramahost that builds against code from outside the
// tree, at pinned versions and hashes, and the functions that require it.

const ohRequire = "require anchat/serverless/oramahost v0.0.0\n"
const ohReplace = "replace anchat/serverless/oramahost => ../oramahost\n"
const ivRequireLine = "require anchat/serverless/introvoprf v0.0.0\n"
const ivReplaceLine = "replace anchat/serverless/introvoprf => ../introvoprf\n"

// introvoprf's go.mod as it is written in the tree.
const ivGoMod = "module anchat/serverless/introvoprf\n\ngo 1.27\n\n" +
	"require github.com/gtank/ristretto255 v0.2.0\n\n" +
	"// the reason it is raised\nrequire filippo.io/edwards25519 v1.2.0 // indirect\n"

// A function that requires introvoprf, as `go mod tidy` writes it (the shape
// intro-issue and mailbox-deposit take): the same go line as every module, no
// toolchain line (under Go 1.27 edwards25519's `go 1.24.0` raises
// nothing), and the indirect requires in a block.
const tidyFunctionGoMod = "module anchat/serverless/intro-issue\n\ngo 1.27\n\n" +
	ohRequire + "\n" + ivRequireLine + "\n" +
	"require (\n\tfilippo.io/edwards25519 v1.2.0 // indirect\n\tgithub.com/gtank/ristretto255 v0.2.0 // indirect\n)\n\n" +
	ohReplace + "\n" + ivReplaceLine

const plainFunctionGoMod = "module anchat/serverless/f\n\ngo 1.27\n\n" + ohRequire + "\n" + ohReplace

var pinnedSum = strings.Join(ivSums, "\n") + "\n"

func tree(t *testing.T, module, goMod, goSum string) string {
	t.Helper()
	root := t.TempDir()
	dir := filepath.Join(root, module)
	if err := os.MkdirAll(dir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "go.mod"), []byte(goMod), 0o644); err != nil {
		t.Fatal(err)
	}
	if goSum != "" {
		if err := os.WriteFile(filepath.Join(dir, "go.sum"), []byte(goSum), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	return root
}

func shape(t *testing.T, module, goMod, goSum string) string {
	t.Helper()
	return moduleShapeProblem(tree(t, module, goMod, goSum), module)
}

func mustRefuse(t *testing.T, got, want string) {
	t.Helper()
	if got == "" || !strings.Contains(got, want) {
		t.Fatalf("got %q, want a refusal naming %q", got, want)
	}
}

// MUTATION: drop introvoprf from the switch (or ivRequires from its allowed
// lines) and the tree's own module, and the tidy shape of its callers, are
// refused.
func TestIntrovoprfAcceptedShape(t *testing.T) {
	if p := shape(t, ivModule, ivGoMod, pinnedSum); p != "" {
		t.Fatalf("introvoprf: %s", p)
	}
	if p := shape(t, "intro-issue", tidyFunctionGoMod, pinnedSum); p != "" {
		t.Fatalf("a function requiring introvoprf: %s", p)
	}
	oneLine := strings.Replace(tidyFunctionGoMod,
		"require (\n\tfilippo.io/edwards25519 v1.2.0 // indirect\n\tgithub.com/gtank/ristretto255 v0.2.0 // indirect\n)\n",
		"require filippo.io/edwards25519 v1.2.0 // indirect\nrequire github.com/gtank/ristretto255 v0.2.0 // indirect\n", 1)
	if p := shape(t, "mailbox-deposit", oneLine, pinnedSum); p != "" {
		t.Fatalf("the same requires one per line: %s", p)
	}
	if p := shape(t, "f", plainFunctionGoMod, ""); p != "" {
		t.Fatalf("a plain function: %s", p)
	}
}

// MUTATION: let the introvoprf branch allow any `require` line and a third
// module joins the build unread.
func TestIntrovoprfThirdDependencyRefused(t *testing.T) {
	mustRefuse(t, shape(t, ivModule, ivGoMod+"require golang.org/x/crypto v0.31.0\n", pinnedSum),
		`"require golang.org/x/crypto v0.31.0"`)
	mustRefuse(t, shape(t, "intro-issue", tidyFunctionGoMod+"require golang.org/x/crypto v0.31.0\n", pinnedSum),
		`"require golang.org/x/crypto v0.31.0"`)
	// Only introvoprf may need what it needs: oramahost may not.
	mustRefuse(t, shape(t, "oramahost", "module x\n\ngo 1.27\n\nrequire github.com/gtank/ristretto255 v0.2.0\n", ""),
		"itself and ../oramahost only")
}

// MUTATION: compare module paths without versions and a downgrade to the
// edwards25519 that has GO-2026-4503 passes.
func TestIntrovoprfWrongVersionRefused(t *testing.T) {
	old := strings.Replace(ivGoMod, "filippo.io/edwards25519 v1.2.0", "filippo.io/edwards25519 v1.1.0", 1)
	mustRefuse(t, shape(t, ivModule, old, pinnedSum), `"require filippo.io/edwards25519 v1.1.0"`)
	oldFn := strings.Replace(tidyFunctionGoMod, "github.com/gtank/ristretto255 v0.2.0", "github.com/gtank/ristretto255 v0.1.2", 1)
	mustRefuse(t, shape(t, "intro-issue", oldFn, pinnedSum), `"require github.com/gtank/ristretto255 v0.1.2"`)
}

// MUTATION: check go.sum lines by module path only (or not at all) and a
// substituted module with its own hash builds.
func TestIntrovoprfWrongHashRefused(t *testing.T) {
	bad := strings.Replace(pinnedSum, "LeOuWr6giplWkkMizx2emfG03SRPJqKt1nfIHLVHQ/0=", "AAAAWr6giplWkkMizx2emfG03SRPJqKt1nfIHLVHQ/0=", 1)
	mustRefuse(t, shape(t, ivModule, ivGoMod, bad), "not a line the lint pins")
	mustRefuse(t, shape(t, "intro-issue", tidyFunctionGoMod, bad), "not a line the lint pins")
	extra := pinnedSum + "golang.org/x/crypto v0.31.0 h1:ihbySMvVjLAeSH1IbfcRTkD/iNscyz8rGzjF/E5hV6U=\n"
	mustRefuse(t, shape(t, "intro-issue", tidyFunctionGoMod, extra), "not a line the lint pins")
	mustRefuse(t, shape(t, ivModule, ivGoMod, strings.Join(ivSums[1:], "\n")+"\n"), "lacks the pinned")
	// A function on oramahost alone has nothing to sum.
	mustRefuse(t, shape(t, "f", plainFunctionGoMod, pinnedSum), "nothing to sum")
}

// MUTATION: accept the require without the replace and the build fetches some
// introvoprf v0.0.0 from the network instead of reading ../introvoprf.
func TestFunctionRequiringIntrovoprfWithoutReplaceRefused(t *testing.T) {
	noReplace := strings.Replace(tidyFunctionGoMod, ivReplaceLine, "", 1)
	mustRefuse(t, shape(t, "intro-issue", noReplace, pinnedSum), "must require introvoprf and replace it with ../introvoprf")
	otherReplace := strings.Replace(tidyFunctionGoMod, "=> ../introvoprf", "=> ../../elsewhere/introvoprf", 1)
	mustRefuse(t, shape(t, "intro-issue", otherReplace, pinnedSum), "../../elsewhere/introvoprf")
	noDeps := strings.Replace(tidyFunctionGoMod,
		"require (\n\tfilippo.io/edwards25519 v1.2.0 // indirect\n\tgithub.com/gtank/ristretto255 v0.2.0 // indirect\n)\n", "", 1)
	mustRefuse(t, shape(t, "intro-issue", noDeps, pinnedSum), "must list")
}

// What was refused before stays refused for every module that does not touch
// introvoprf.
func TestExistingRefusalsStand(t *testing.T) {
	block := "module anchat/serverless/f\n\ngo 1.27\n\nrequire (\n\t" +
		strings.TrimPrefix(ohRequire, "require ") + ")\n" + ohReplace
	mustRefuse(t, shape(t, "f", block, ""), `"require ("`)
	mustRefuse(t, shape(t, "f", strings.Replace(plainFunctionGoMod, "go 1.27\n", "go 1.27.0\n", 1), ""), `"go 1.27.0"`)
	mustRefuse(t, shape(t, "f", plainFunctionGoMod+"toolchain go1.27.4\n", ""), `"toolchain go1.27.4"`)
	// introvoprf's branch no longer has a go line or a toolchain line of its own: the one form, `go 1.27`, for it too.
	mustRefuse(t, shape(t, ivModule, strings.Replace(ivGoMod, "go 1.27\n", "go 1.27.0\n", 1), pinnedSum), `"go 1.27.0"`)
	mustRefuse(t, shape(t, "intro-issue", tidyFunctionGoMod+"toolchain go1.27.4\n", pinnedSum), `"toolchain go1.27.4"`)
	mustRefuse(t, shape(t, "intro-issue", strings.Replace(tidyFunctionGoMod, "go 1.27\n", "go 1.24.0\n", 1), pinnedSum), `"go 1.24.0"`)
	mustRefuse(t, shape(t, "f", strings.Replace(plainFunctionGoMod, ohReplace, "", 1), ""), "must require oramahost")
	root := tree(t, ivModule, ivGoMod, pinnedSum)
	sub := filepath.Join(root, ivModule, "inner")
	if err := os.MkdirAll(sub, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(sub, "x.go"), []byte("package inner\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	mustRefuse(t, moduleShapeProblem(root, ivModule), "a package inside a function module is not read")
}
