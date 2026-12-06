#!/usr/bin/env python3
"""The CI-fix guard (CI never runs on a CI fix). Standard library only.

A pull request whose title, after an optional leading `WIP: ` / `[WIP] ` and an optional `[x.y.z]` / `[next]` bracket, starts with
`ci:` or `ci(` starts no job: the guard is part of every pull-request job's `if:`, so nothing runs before it (a guard step would
already hold a runner). Some forges' expressions have no regex, so the workflow says it with startsWith/contains (case-insensitive,
as in Actions); this test evaluates that expression from the workflow file itself and holds it equal to CI_TITLE on TITLES.
A draft (`WIP:` / `[WIP]`, pull_request.draft) skips every job anyway, so the expression need not strip the WIP prefix.
Known over-match, accepted: a title starting `[` with `] ci:` later in it (`[next] feat: [x] ci: y`).

A push of CI files alone (the workflows, this test) runs nothing either: `paths-ignore` on push and pull_request.

Usage: python3 -I scripts/test_ci_guard.py [workflow file]   (default: the repository's only workflow)"""
import glob, os, re, sys, unittest

CI_TITLE = re.compile(r"^(?:WIP:\s*|\[WIP\]\s*)?(?:\[(?:next|\d+\.\d+\.\d+)\]\s*)?ci[:(]", re.I)
GUARD = ("startsWith(github.event.pull_request.title, 'ci:') || startsWith(github.event.pull_request.title, 'ci(') || "
         "(startsWith(github.event.pull_request.title, '[') && (contains(github.event.pull_request.title, '] ci:') || "
         "contains(github.event.pull_request.title, '] ci(')))")
TITLES = [
    ("ci: one run per commit", True), ("ci(runners): x", True), ("CI: upper", True), ("[next] ci: cut", True),
    ("[next] ci(matrix): cut", True), ("[0.4.9] ci: x", True), ("[1.0.27] ci(mobile): x", True), ("WIP: [next] ci: x", True),
    ("[WIP] ci: x", True), ("[next] feat: avatars", False), ("[1.0.27] fix(mobile): crash", False), ("fix: ci: words", False),
    ("feat(ci-light): x", False), ("circle: x", False), ("cil: x", False), ("[next] docs: CI notes", False),
    ("quiet agents: woken only when addressed", False), ("", False),
]
ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))


def evaluate(expr, ctx):
    """A small evaluator of the Actions expression subset the guard uses: ! && || == != ( ), 'strings', null-safe context paths,
    startsWith and contains (case-insensitive, a null is '')."""
    toks = re.findall(r"'(?:[^']|'')*'|&&|\|\||==|!=|!|\(|\)|,|[A-Za-z_][\w.\-]*", expr.strip().removeprefix("${{").removesuffix("}}"))
    pos = [0]
    peek = lambda: toks[pos[0]] if pos[0] < len(toks) else None
    def take(t=None):
        tok = toks[pos[0]]; pos[0] += 1
        assert t is None or tok == t, (t, tok, expr)
        return tok
    s = lambda v: "" if v is None else str(v).lower()
    def primary():
        t = take()
        if t == "!": return not truthy(primary())
        if t == "(":
            v = orx(); take(")"); return v
        if t.startswith("'"): return t[1:-1].replace("''", "'")
        if t in ("true", "false"): return t == "true"
        if t == "null": return None
        if peek() == "(":
            take("("); args = [orx()]
            while peek() == ",": take(","); args.append(orx())
            take(")")
            if t == "startsWith": return s(args[0]).startswith(s(args[1]))
            if t == "contains": return s(args[1]) in s(args[0])
            if t == "cancelled": return False
            raise ValueError(t)
        v = ctx
        for part in t.split("."): v = v.get(part) if isinstance(v, dict) else None
        return v
    truthy = lambda v: v not in (None, False, "", 0)
    def cmp():
        v = primary()
        while peek() in ("==", "!="):
            op = take(); w = primary(); v = (v == w) == (op == "==")
        return v
    def andx():
        v = cmp()
        while peek() == "&&": take(); w = cmp(); v = truthy(v) and truthy(w)
        return v
    def orx():
        v = andx()
        while peek() == "||": take(); w = andx(); v = truthy(v) or truthy(w)
        return v
    v = orx(); assert peek() is None, (toks[pos[0]:], expr)
    return truthy(v)


def jobs(text):
    """{job: its `if:` (or None)} from the workflow's text: a job is a 2-space key under `jobs:`."""
    out, cur, in_jobs = {}, None, False
    for line in text.splitlines():
        if re.match(r"^jobs:\s*$", line): in_jobs = True; continue
        if in_jobs and re.match(r"^\S", line): in_jobs = False
        if not in_jobs: continue
        m = re.match(r"^  ([\w-]+):\s*$", line)
        if m: cur = m.group(1); out[cur] = None; continue
        m = re.match(r"^    if:\s*(.+)$", line)
        if m and cur and out[cur] is None: out[cur] = m.group(1).strip()
    return out


def is_wip(title):
    return title.upper().startswith(("WIP:", "[WIP]"))


def pr_ctx(title, draft=None):
    """The pull_request context a forge sends: draft is true for a WIP: or [WIP] title."""
    draft = is_wip(title) if draft is None else draft
    return {"github": {"event_name": "pull_request", "event": {"pull_request": {"title": title, "draft": draft}}}}


WORKFLOW = None


class Guard(unittest.TestCase):
    def setUp(self):
        self.text = open(WORKFLOW).read()
        self.jobs = jobs(self.text)
        self.assertTrue(self.jobs, WORKFLOW)

    def test_guard_matches_the_regex(self):
        for title, ci in TITLES:
            self.assertEqual(bool(CI_TITLE.match(title)), ci, title)
            if is_wip(title): continue  # a draft: every job skips on pull_request.draft, the guard need not see it
            self.assertEqual(evaluate(GUARD, pr_ctx(title)), ci, title)

    def test_every_job_has_the_guard_or_never_runs_on_a_pull_request(self):
        for job, cond in self.jobs.items():
            self.assertIsNotNone(cond, f"job {job} has no if: (it would start before any guard)")
            if "github.event_name != 'pull_request'" in cond: continue
            self.assertIn(GUARD, cond, f"job {job}: the guard is not in its if:")

    def test_a_ci_title_starts_no_job_and_a_product_title_runs(self):
        for title, ci in TITLES:
            ran = [j for j, c in self.jobs.items() if evaluate(c, pr_ctx(title))]
            if ci: self.assertEqual(ran, [], title)
            elif title: self.assertTrue(ran, title)

    def test_a_draft_starts_no_job(self):
        self.assertEqual([j for j, c in self.jobs.items() if evaluate(c, pr_ctx("WIP: [next] feat: x", draft=True))], [])

    def test_ci_files_alone_run_nothing(self):
        on = self.text.split("\njobs:", 1)[0]
        for event in ("push", "pull_request"):
            block = re.search(rf"^  {event}:\n((?:    .*\n|\s*\n)*)", on + "\n", re.M)
            self.assertIsNotNone(block, event)
            body = block.group(1)
            for path in ("workflows/**", "scripts/test_ci_guard.py"):
                self.assertTrue(re.search(rf"\"!?[.\w/]*{re.escape(path)}\"", body), f"{event}: {path} not ignored")


if __name__ == "__main__":
    args = [a for a in sys.argv[1:] if not a.startswith("-")]
    found = glob.glob(os.path.join(ROOT, ".gitea/workflows/*.y*ml")) + glob.glob(os.path.join(ROOT, ".github/workflows/*.y*ml"))
    WORKFLOW = args[0] if args else (found[0] if len(found) == 1 else sys.exit(f"name the workflow: {found}"))
    unittest.main(argv=[sys.argv[0]] + [a for a in sys.argv[1:] if a.startswith("-")])
