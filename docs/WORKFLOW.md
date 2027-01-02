# How work lands in this repo

## Identity

Everything that lands is Zeyad's work and reads that way.

    Zeyad  Ali <dght839@gmail.com>

Every commit is authored and committed under that identity. No Co-authored-by, no Generated-by,
no tool or assistant named in code, comments, docs, file names, branch names or commit messages.
If a tool sets a different identity, fix it before you push.

A patch carries its author in its `From:` line, and `git am` honours that line rather than the
repository's config. A replay does not: `git am`, `git rebase` and `git cherry-pick` re-create each
commit, the author survives from the original, and the committer is taken from the machine that ran
them. So every patch applied or branch replayed here is re-committed under both fields before it is
pushed, and the tree is shown unchanged across the amend:

    GIT_AUTHOR_NAME='Zeyad  Ali' GIT_AUTHOR_EMAIL=dght839@gmail.com \
    GIT_COMMITTER_NAME='Zeyad  Ali' GIT_COMMITTER_EMAIL=dght839@gmail.com \
    git commit --amend --reset-author --no-edit

`--author=` alone is the half-fix that leaves this open: it sets the author, which a replay already
preserved, and leaves the committer the machine's. So is `--reset-author` on its own: the four
variables are not optional, because `--reset-author` with nothing set takes both fields from the
machine's config and makes the author `Instinct Agent` as well - worse than leaving the commit alone.
Measured on 2026-12-12 in a scratch repository whose `user.name` is `Instinct Agent`: with the four
variables the commit ends correct in both fields; with `--reset-author` alone it ends `Instinct Agent`
in both. `scripts/check-commit-identity.js` refuses the machine committer, and on 2026-12-12 it did.

The patch-id is a fact for people and, since #3054, a mechanism for the gate: a verdict line has
to name the head being merged, its tree, or the cut's patch-id. The id a line must name is the
diff from the merge base to the head, so on a two-commit pull it is neither commit's own id -
#3054's head commit alone was 7f099b8b where the line needed f6e2cdde - and the gate computes that
id from the merge base and admits the line only when it equals it, whole and never by prefix. A
line naming a different diff fails the run rather than being quietly dropped, so what a re-cut
costs is the old line's withdrawal: it cannot stay in the body beside the new one, because a
superseded verdict is a red check on a pull that is otherwise ready, and a `Superseded:` line
clears a refusal and not a verdict. That red holds even when a current line is posted beside the
stale one: on #3224 a signature at 4df74785 and a refusal at 04895ac5 stayed in the thread while the
diff was signed again, and `verdict` refused with "a verdict line names a patch-id that is not the
diff being merged" until the older lines were deleted. That is the message once the refusal is gone,
not the one a reader gets while it is still there: the gate answers a refusal it cannot account for
before it compares a patch-id, so a stale refusal left beside a current line stops the run with "a
refusal names something that is not this cut, and neither the body nor a comment says it was
superseded", and the patch-id message follows only after the refusal is superseded or deleted.

And it is the patch-id, not the head, that a line describes. A head that moves with its patch-id
unchanged still matches - #3224 went from 50ee22ff to 0acbdf2a with the tree byte-identical and the
id recomputed to the signed value - while a patch-id that moves always needs a new line. An amend
that only changes the head, which is what a replay's identity fix is, therefore costs no signature,
which is why it is taken before the checks are read rather than after: `docs/commit-identity.md`
step 1 carries that rule and the commands that check it.

**And that withdrawal is a manual step, not a button.** No lane can edit or delete a comment: the
surface a lane has is post, list and read, so a stale verdict line posted as a comment comes off a
pull only when whoever holds the token calls `DELETE /repos/<owner>/<repo>/issues/comments/<id>`.
That had to be done by hand more than once on 2026-12-31, and the cost of getting it wrong is a red
check on a pull that is otherwise ready. So a cut is settled before a signature is asked for, and a
change after one is a new cut with its own id rather than an edit to the one that was signed. A
patch-id-only line is the one that survives rework, but it stops when the run has nothing to
recompute from - the gate needs `--base`, which `pr-verdict.yml` passes it - so the id and the base
travel together or the line is not checked at all.

The id also drops where in a file the change landed, which is the limit the comparison inherits:
two insertions in different functions of one file carry the same id. A replay changes that head even
when the patch-id survives: #2635 was replayed from 5051f2b9 onto ea4c3f3f on 2026-12-23 with
patch-id 7c1ce51c unchanged, both lines carried it, and `pr-verdict` failed because the lines named
the head that was no longer being merged. So a replay is a new landing in every way that costs time
- new head, new tree, new verdict - and the patch-id buys only the re-review of the content.

A replay preserves the patch-id - the number a reviewer's verdict names - only while nothing else has
touched the same file. The replayed commit gets a new sha and a new tree, and the patch-id is hashed
over the diff including each hunk's context lines, so if a landing since your cut edited a file your
cut also edits, the context under your hunks has moved and the id has moved with it: the verdict has
to be re-signed. Check before you replay rather than after you push a head whose signature no longer
matches:

    git log --oneline <old base>..<new base> -- <the files your cut changes>

An empty answer means the replay is a zero-signature move. Anything on that list means a re-sign is
coming, and the lane should say so when it reports the new head. The list is a test of the common
case, not a proof of the absence of a re-sign: a landing that renames or moves a file the cut edits,
or one that changes how the diff renders (`.gitattributes`, a whitespace setting), can move the id
without appearing under the old path. So the id you compute after the replay is the verdict - an
empty list only tells you which case you are probably in. Measured on 2026-12-12: #1547 was
replayed from `af16213b` onto `29637326` and came back with patch-id `c0601c5b` instead of the signed
`4421dbf5`, with its own four files unchanged - because #1544 had landed in
`scripts/guard-manifest.json` in between, and that is a file #1547 also edits. Check both fields on every branch you touch, not only the one in
hand - a branch's commits stay on its PR page after it merges, and since nothing is squash-merged the
commit that lands is the branch head itself.

## One change at a time

- Work on a branch named for the change.
- Small PR. The body says what it changes and which open items it closes, and which it does not.
- Review before merge. A PR merges on an approve plus green checks, never on "it looks fine".
- One merge at a time into `master`, then re-validate before the next.

## Review

Whoever reviews returns one of two answers:

- APPROVE
- CHANGES REQUESTED, as a numbered list: file, line, issue, fix, severity.

The author fixes its own PR, with at most two rounds. After two rounds it goes to Zeyad.
A second opinion from an outside review service is welcome and is never a gate: nothing merges on it.

### What a verdict line carries

A verdict line names what was measured, not an adjective. The review half is the line itself -
`Reviewed-by: <name>, head <sha>, base <sha>` - and it may be posted as a comment on the pull request
rather than written into the body: `pr-verdict` reads both, and a line means the same thing in either
place.

**Name the head and the base together: `Reviewed-by: <name>, head <sha>, base <sha>`.** That pair is
what the gate replays - it takes the diff `<base>..<head>` and compares it against the diff being
merged: the file set, the changed lines of each file in order with the code they sit beside, and the
file blobs when both sides were cut from the same base. It survives the thing that strands every other
shape: a re-parent changes the head, changes the tree and leaves the change alone, so a line naming a
tree stops being true the moment `master` moves under it, while a line naming a base keeps naming the
same diff. What it does not survive is a move that changes the code those lines sit beside, or a file
whose blob changes: the line then names a diff the pull no longer carries, and the gate refuses it by
name rather than dropping it. #2998 is the case it was learned on - one file of test
added to a signed cut moved the head and the tree and left the change exactly as it was.

**The pair has a limit, and it is the one that strands: it dies when the head is deleted.** The gate
reads `git diff <base>..<head>` from the two commits the line names, so a head that only gained a
commit still replays - that is #2998 - but a head removed by a force-push cannot be read at all, and
equal content does not help because the gate never reaches the comparison. A line naming a deleted
head **with its base** is stopped outright - "a verdict line names a head this checkout does not have" -
which says the range could not be read rather than that its content differs, and the same line with a
base the checkout does not hold stops with the base's own sentence. A **head-only** line naming a
deleted head has no range to replay and fails "the verdict names neither the head nor its tree, and no
range whose content matches".

**So choose by what the branch will do, not by preference.** Where the head may be force-pushed or
deleted, name the **patch-id alone**: it names content and no commit, so it survives any rework - the
id is compared whole to the one the check computes from the merge base, and the line itself needs no
head, tree or base - the run does, because the workflow passes `--base` so the id has something to be
computed over. Where the head will only gain commits, or the old head stays reachable, name **head and
base**: it survives that move and a person can check it, which an id cannot offer.

**What the gate accepts, shape by shape**, each of these driven against `scripts/pr-verdict-gate.mjs`
rather than read off it:

- A line has to name the head, the head's tree, or the cut's patch-id. `base`, `merge-base` and
  `range` are context for the replay, so a line carrying only one of those is refused by name: "a
  review line names only a base or a range" - at any length, because a base on its own can never admit
  a line.
- Length: a `head` or a `tree` shorter than forty characters is refused as short, before anything is
  compared; a `base` is refused by the base/range rule when it is the only field, and by the short-sha
  rule when it rides with a head.
  Below seven characters a sha is not a field at all, so the refusal is not about length: the line does
  not parse. Alone, it answers "a verdict line starts with the label and carries nothing this gate can
  read". The boundary a lane meets first is therefore seven, not forty - driven at all three: six
  characters alone, six beside a line that parsed, and seven.
- A line that starts with the label and does not become fields is answered by its parse, whichever the
  count. The answer names the line, the separator it used, and the lanes that did parse. On a run short
  of signatures it is the refusal that speaks, so "fewer signatures than this cut requires" is not
  printed beside it: the count is short because the line did not parse, and a lane told the count goes
  looking for a reviewer that already signed. On a run whose count is met it is a note on stderr and the
  run passes, because a signature that names nothing simply does not count. Driven at both counts.
- `head <sha>` on its own is admitted when it names the head being merged, and it needs no base. A
  commit outside this pull named alone fails ("the verdict names neither the head nor its tree, and no
  range whose content matches"), and an older commit of the cut named alone stops the run ("a verdict
  line names a head and no base, so the signed diff cannot be reconstructed").
- A bare `tree` is admitted only when it names the head's tree.
- `head <sha>, base <sha>`, or the same line with `range <base>..<head>` in place of the base, is
  admitted when the diff it names is the one being merged: same files, then the changed lines of each
  file in order.
- `patch-id <id>` is admitted when it is the id this gate computes from the merge base, compared whole
  and never by prefix - a truncated id is simply a different id, not a short one. **It also needs the
  run to have been given `--base`**, because that is what the id is computed from: a gate run without
  one stops the line with "a verdict line carries a patch-id and nothing else, and this run has nothing
  to compute it from". The verdict workflow passes it (its `--base` argument), so CI admits the shape; a lane
  running the gate by hand must pass it too, or it will refuse a line CI would have accepted and read
  the refusal as a rule about the form.
- Two refusals those rules add, and a reader who has written either has written a line nothing will
  count: a verdict line carrying `for:` ("a verdict line carries `for:`, which is a field of a
  refusal"), and a head beside a tree that head does not have ("a verdict line names the head and a
  tree that is not the head's").

**What survives what, because the two moves are not the same move.** A **re-parent** changes the head
and the tree, because the new base's files are in the tree. A **re-creation on push** - an amend that
keeps the content - keeps the tree and changes the head. Driven on a re-parented cut:

- a head-only line **dies with the head it named**: it fails "the verdict names neither the head nor
  its tree, and no range whose content matches";
- a bare tree line **dies when the tree changes**, which a re-parent always does and a re-creation on
  push does not: the tree signed before a re-parent is not the tree being merged, and the same line
  naming the tree the head has now is admitted;
- a line naming the head with its base, or the patch-id alone, **survives a re-parent**: the base lets
  the gate rebuild the diff that was signed, and the id is recomputed from the merge base rather than
  compared to a commit.

A comment counts only from an author GitHub reports as `OWNER`, `MEMBER` or `COLLABORATOR` - the
write set, the same people who could have edited the body the check already reads - so nobody copies
signature lines into a body by hand any more, and a comment from an account that merely commented is
not a signature. That filter is coarse and it is meant to be: every lane here acts through one
identity, so it says the author could have written the body, not which lane wrote the line. The check
reads the current comments at run time, the same way it re-reads the body, so an edited comment is
seen and a comment deleted before the check ran is not.

A CI claim beside the line has to carry the run id and the state
word as the run page prints it: `queued`, `in_progress`, `completed`, and for a completed run
`success`, `failure`, `cancelled` or `skipped`. A line that says "checks green" without a run id
cannot be checked by the next reader, and one that cites a run on a different sha has cited a
different commit.

A cancelled run is neither red nor green. Nothing failed, so it is not a failure to investigate;
nothing passed, so it is not evidence, and a line citing one has cited no evidence. When a run
comes back cancelled, wait for a completed run on the same head and cite that, or write the line so
it says CI did not complete and the verdict is on the code alone. The two are different claims and
the body should not blur them.

The ruleset already refuses a merge on a head whose required contexts are not successful, so this
is not a second gate: it is the difference between a line a reader can verify and one that merely
sounds verified.

## Before a push: the body's file list

`node scripts/check-body-file-list.mjs --pull <n>` compares the files a pull request's body names with the files its commits actually carry, and exits 1 on either direction. Run it immediately before the push that opens or updates a pull request - a body whose file list is shorter than its commit is a commit that reverts something, and #2567 was one: its tree had captured a spec from before another cut landed, and the range's own diff could not show it, because one commit added the file and the next deleted it.

`node scripts/check-raw-command-double-population.js` holds the spec files that build the raw-command double as a recorded population: the family is every export of `tests/helpers/raw-command.ts` whose name ends in `RawCommandDouble`, and `tests/guards/raw-command-double-population.json` records which spec files use which member. It exits 1 when a recorded file stops using a member or moves to another one, and when a member of the family has no importer; a file that joins is a finding as well, because the recorded population is what the leaving check reads. The family and the population are both read from the syntax tree rather than from the text, so a commented-out import, a string or a template literal carrying one, a type-only import and a re-export do not count as a use, while a real dynamic `import()` does; a spec that does not parse exits 2 instead of dropping out. The same population is asserted inside `tests/unit/raw-command-double-population.spec.ts`, so it is checked on every merge. Run the CLI with `--write` when a change to the family is intended - it refuses under `CI`, `GITHUB_ACTIONS` or `CONTINUOUS_INTEGRATION`, because a snapshot that can be regenerated in CI is a check that cannot fail - and commit the snapshot so the decision is visible in a diff.

`npx ts-node -r tsconfig-paths/register scripts/report-refunded-minor-drift.ts` folds every order whose `refundedMinor` column carries a figure and whose log has at least one event, and prints the rows where the two disagree - the column's figure, the folded figure, the provenance and the signed delta - split into a writable set (`events`: the log spoke, so a repair is a cache refresh) and a read-only set (`column`: the log is silent, and the column may be the only record of money that moved). It writes nothing and exits 0 whatever it finds. Run it before a cut that changes what writes `refundedMinor`, and when the nightly replay reports a row it cannot explain: it is the measurement the next refund write rests on.

`GITHUB_TOKEN=... node scripts/check-body-shas.mjs --pull <n>` reads every sha in a pull request's body and exits 1 unless each one is the head, the base, the tree, the patch-id, or sits on a reviewer's `Reviewed-by:` line - which names the head it signed, and is not always the head being merged - and unless every `git diff --name-status <base>..<head>` line in the body ends at the current head. The exemption is a reviewer's verdict block - `Reviewed-by:` or `Refused-by:` and the paragraphs under it - and, on a `Superseded:` line, that line alone. `### Signed` sits near the end of a body, so exempting everything after it would exempt the tail, which is where an edit lands when it appends rather than replaces; and a `Superseded:` line names a value that is stale by definition, so a block under it is a place to park a stale sha with prose around it. CI runs it in the `identity` job on every pull request, so a body's shas are checked at check time; run it by hand only for a body you have not pushed yet, beside the file-list check. On 25 December two stale shas reached a body that way: the header still said `2e4ce511..610b38c` and the provenance line still carried head `610b38c0...` and patch-id `3df2fac3...` from a cut the branch had left behind, both left by edits applied to a copy of the body older than the last PATCH. Neither broke a gate, and both sent a reader to a head that no longer existed.

`node scripts/owed-checks.mjs <head>` answers what a head still owes, which the check-runs list cannot: that list says what has reported, and a run never created, a run created with no job started, and a run whose scope job skipped the suite are one absence in it. It reads `.github/workflows` for the workflows whose triggers include `pull_request` or `pull_request_target` - from the documents rather than from a list, so a workflow added tomorrow is included - and prints one line per workflow with one of four states: `no-run` (no run exists for the head), `no-jobs` (a run exists and no job started in it), `pending` (jobs exist and the run has not completed), `completed` with its conclusion. Where a workflow declares a scope job - a job whose id or name says scope, which today is e2e.yml's `e2e-scope` and ui-e2e.yml's `ui-scope` - that job's conclusion is printed beside the run's, because a suite skipped by its scope job is a completed/success run and the check-runs list cannot say so; `ci.yml`'s `apps-scope` is a step, not a job, so it is not one. It is a read and not a gate: a head pushed ten seconds ago legitimately owes every workflow, and the age at which an absence becomes a problem is the caller's decision, so the exit code says whether the read happened (0) or could not (2) and never whether the answer was good. `--runs-file` and `--jobs-file` take saved API payloads and need no token or network, the same shape `check-body-shas.mjs` takes, so a lane can run it against a response it already has; without them it reads the workflow-runs endpoint and then each run's jobs, and refuses with 2 rather than answering unauthenticated. It exists because on 27 December a reader looked at the absent checks on `bf882dbd` and concluded the lane would never report, citing a `paths:` filter that neither e2e.yml nor ui-e2e.yml has - the lane existed and was queued, and one call would have said so.

## The gates a cut runs come from the workflow

A body's gates line is typed by whoever cut it, and the set of checks the `main` job runs is larger
than anything anyone types. On 2026-12-29 two cuts in a row shipped with a step red that the gates
line did not mention - a money-refusal surface check, then an optional-column filter whose pin moved
when the cut edited the function it pins - because the cutter ran the checks they remembered.

    node tools/run-main-gates.mjs

runs every step of the `main` job that invokes `node` on a `scripts/` path - 37 of its 47, with the
workflow's own arguments and inline environment - and labels each one `PASS`, `FAIL`, `ALLOW` (failed,
and named on the command line as an environment exception), `SKIP` (selected and not run, with the
reason: gated by CI, a run block of more than one command, a type gate, or a file an earlier step
writes), `RUNTIME` (it refused this Node rather than judging the tree) or `ENV` (it refused this box -
a binary CI installs and the box does not have - rather than the tree, and the run then exits 3 if
nothing else failed). Write the gates line from
what those commands printed. `docs/gates-before-a-cut.md`
has the details, including the six scripts that fail when invoked any other way and what each needs.

## What "green" means

- lint, build and typecheck always run.
- Tests run where a test target exists. Today only auth-service has one, and it asserts nothing
  (audit row 474). `npx nx affected -t lint test build` is not a test gate until real targets exist.
- Do not report a PR as tested because an empty suite passed.

### A run's state is read from two endpoints, not one

A workflow run's status is reported from the API, and one response can be hours out of date. On
2026-12-29 a lane read `runs/<id>/jobs` at 19:45 and got `in_progress` for `ui-flows` on the head
that was master; it reported a hung job and a timeout that was not gating, and a row was filed on
it. The run had finished green at 17:46:54, and `commits/<sha>/check-runs` said so the whole time -
the same endpoint that lane had used minutes earlier on another pull.

So before a run's state is reported, or acted on, read it from two places: the run's own
`runs/<id>` or `runs/<id>/jobs`, and `commits/<sha>/check-runs` for the same job name. A
disagreement is not a tie to break: it means the run is not settled, so do not land on it. Re-read
both once the run's own endpoint has had a minute to catch up, and if they still disagree, say so in
the report with both readings and the times. The failure this prevents is not "the API lies" - it is
a lane reporting a state while holding the second source in its hand.

### When a required check will not clear

Branch protection reads the **highest run id** for a check's context, not the newest success. A push
that creates two `verdict` runs - two events at once, which `pull_request: [opened, synchronize,
reopened, edited]` allows - leaves two check-runs on the head, and if the higher id failed, the
required check stays failing however many times the successful one is re-run.

On 2026-12-31 the hand hit this three times: `Repository rule violations found - Required status
check "verdict" is failing` on a head whose verdict check-run read success. Re-running the successful
run changed nothing; re-running the **failing** run id - the higher of the two the same push created,
53193419454 against 53193419144 - cleared it and the merge went through first time.

So: list the runs for the head, and if one workflow has two runs created at the same second, re-run
the one that FAILED. Re-running the one that passed adds a third run id below the failing one and
changes nothing that protection reads.

`pr-verdict.yml` now stops the double creation instead of leaving it to be learned: it carries the
same concurrency group `ci.yml` does, so a push to a pull leaves one live verdict run and the older
of two is cancelled rather than left failing.

### A piped exit code is not a gate result

`node scripts/x.js --strict 2>&1 | tail -3; echo $?` prints `tail`'s status, so a red run reads as
0. That command is an example and the shape is wider than it: any gate whose output is piped, with
`$?` read after the pipe, reports the last stage and not the check. Take the code from the program:
no pipe at all with the output captured separately, which cannot be got wrong; `set -o pipefail`
before the pipeline, in bash or zsh; or `${PIPESTATUS[0]}` after it, in bash, when the pipeline has
already run. On 2026-12-29 this put a wrong number in a lane's report about a guard that had exited
1, and the same reading is how a manifest mutation can look like a pass.

Reading the code correctly is half of it, and 2 is not 1: a check that could not run is not a check
that failed, and this file says what a 2 is worth in two places below - the pre-push hook, where
exit 2 prints a warning and lets the push through, and the `typecheck-changed-apps.js` paragraph,
where 2 means the check could not run and 2 is never a pass.

### A green jest run is not a compile

The unit transform is ts-jest with `diagnostics: false` and `isolatedModules: true`, so it
transpiles each spec without parsing it. A spec with a syntax error still runs green: on
2026-12-07 a spec ended with two closing braces in the wrong order, jest reported 3 of 3 passing,
and `tsc` reported "Declaration or statement expected" twice at line 90. A suite result and a
compiling file are two different claims, so compile the spec before pushing it.

The whole tree:

    node --max-old-space-size=2048 scripts/typecheck-specs.js

Exit 0 means no error outside the recorded baseline and no baseline entry that has stopped
happening. The heap flag is not optional - the script's header records that a default heap aborts
with exit 134 and prints no error at all, which reads exactly like a clean run. The script takes no
path argument, so it cannot check one file.

The specs this branch changed, which is the command to run before a push:

    node --max-old-space-size=2048 scripts/typecheck-changed-specs.js

CI runs this same command on the diff a pull request brings, as a step in the `typecheck` job, so
this is the local half of that gate and not a substitute for it.

`npm ci` installs a pre-push hook that runs that same command, so the check happens before the push
rather than in the `typecheck` job after it. That is not a convenience: three pull request heads in
one evening were refused for two unused imports each (TS6133), which no reviewer catches by reading -
an unused import is not wrong, it is merely unused. The hook blocks on exit 1 only; exit 2, the
check could not run, prints a warning and lets the push through, because a hook that blocks on an
environment is one people learn to bypass. `git push --no-verify` skips it once, deleting
`.git/hooks/pre-push` stops it, and `node scripts/install-pre-push.mjs` puts it back.

The hook also runs the aggregate, `node scripts/typecheck.js`, when the pushed diff changes
something that can move a type another project compiles - `packages/`, `prisma/`, `tests/`, or a
`tsconfig*.json`, `package.json` or `package-lock.json` at any level - and only then. The per-app
arms compile the projects a diff touches, and none of them compiles the tree as a set, so a shared
type written from one caller's shape passed every local arm and reddened the `typecheck` job, which
compiles all seventeen projects in three inline steps. A docs or scripts change cannot move a type,
so it keeps the fast path; the aggregate costs 73 seconds warm on a 1-CPU box.

It takes the changed spec files from `git diff origin/master...HEAD`, the working tree's uncommitted
edits to tracked specs, and untracked ones, writes
the temp config described below, compiles only those, and compares the result with the recorded
baseline through the same comparison the whole-tree script uses. Exit 1 names the file and the code
of every error the baseline does not record. Exit 2 means the check did not run - git failed,
`prisma generate` failed, the config could not be written, or the compiler did not finish - and 2 is
never a pass. It takes `--base` for a base other than origin/master, and `--files a.spec.ts,b.spec.ts`
to name files itself.

The specs a change can reach, which is a selection rather than a gate and is run deliberately:

    node scripts/select-affected-specs.js [--base origin/master] [--files a.ts,b.tsx]

It walks importers from each changed non-spec file through `apps/`, `packages/` and `tests/helpers/`
to a fixed point, selects every spec that imports anything in that closure, adds every spec whose own
source names a changed path under `scripts/` - a spec that spawns a script imports nothing from it, so
no importer edge can ever exist - unions that with a filename-area filter, and prints the selector that
chose each file - `closure(2)`, `text(scripts/x.js)`, `filename(refund)`, `changed`. It is not a
ci.yml step: it produces a list no automated consumer reads, and a reviewer who wants a closure builds
one. The counts it prints are not coverage, and the output is shaped so they cannot be read that way:
the headline is the unique selected set, and under it the run separates the part that responded to the
diff - the specs the change itself touched, the specs that reach it through the closure, and the specs
that name a changed script - from the by-name baseline, which matches each spec's own filename and
therefore selects the same set whatever the diff contains. A one-file YAML change reports the same
by-name count as a change to the refund module. The reason counts overlap, because one spec can be
selected by more than one arm, so they do not add up to the total. The register entry in
`scripts/guard-manifest.json` records that decision rather than leaving it as an omission.

The apps and packages this branch changed, which is the other command to run before a push:

    node --max-old-space-size=2048 scripts/typecheck-changed-apps.js

It picks every project that covers a changed path - a service from its `tsconfig.app.json`, a `-ui`
app from its `tsconfig.json`, a browser package from its own project - prints the set it chose, and
compiles each one at the same 2048 MB cap. The printed set is part of the output on purpose: on
2026-12-13 two cuts were called green by checks that named a set they had not measured, and both had
a duplicate identifier in an app that only that app's own project could see. Errors are compared by
file: one in a file the branch touched fails the command, one elsewhere in the same project is
counted and printed, so a project that already reports errors against a stale generated client still
has a usable signal. Exit 2 means it could not run - including a changed path under `apps/` or
`packages/` that no project covers - and 2 is never a pass. It takes the same `--base` and `--files`
arguments as the spec gate.

One command looks right and checks nothing, and it is worth knowing before it is typed:

    npx tsc -p apps/<service>

That names the directory, so `tsc` reads `apps/<service>/tsconfig.json`, which is a solution file -
`files: []` and a reference - and compiles no file at all. Measured on `apps/order-service`: 627 ms,
no output, exit 0, nothing listed, while `-p apps/order-service/tsconfig.app.json --listFiles`
takes 18 s and lists 834 files. A green in under a second is the shape to distrust. The project is
`apps/<service>/tsconfig.app.json`; a `-ui` app is the other way round, and its own
`apps/<name>-ui/tsconfig.json` is the project `next build` uses.

One file, by hand, if the script itself is what is in question:

    printf '{"extends":"./tsconfig.specs.json","include":[],"files":["unit/<name>.spec.ts"]}\n' > tests/tsconfig.specs.one.json
    npx tsc -p tests/tsconfig.specs.one.json --noEmit
    rm tests/tsconfig.specs.one.json

The temp config is written inside `tests/` because its `extends` path resolves relative to that
directory; both temp names are listed in `.gitignore` so a forgotten one cannot be committed. Any
output at all is a finding about that file.

Fix what is real, account for what is not ours, and re-record the baseline last and only for the
remainder - and report the line before it is added, never to turn the gate green.

## Never

- Never push to `master` directly. Never force-push, with the one exception below.
- Force-with-lease is allowed on the branch of a pull request that lane opened, and only there. A
  replay after master moved, or a fix a reviewer asked for, rewrites that branch, and the new head
  reaches the pull request with
  `git push --force-with-lease=<branch>:<the exact prior head> origin <branch>` - named against the
  head it expects to replace, so a head the lane has not read is refused rather than overwritten.
  Never against `master`, never against `merge/**`, never a branch another lane is working: two lanes
  routinely work one pull request's branch, so this is the branch of a pull request you opened, not a
  branch you happen to have checked out. Reviewers and landers still do not push at all.
- Never commit secrets, keys or tokens.
- No dependency upgrades without Zeyad's explicit OK.
- Do not change the signing key.
- Do not commit working notes, handoff files or anything describing how the work was produced.
  Handoff goes in the PR conversation, where it belongs to that change.

## PR age

An open PR with no movement for three days is closed or refreshed. A queue that keeps old PRs open
stops moving.

## The queue

The queue lives on the `queue` branch, in `docs/QUEUE.md`: what is open grouped by scope
(orders/payments, core services, frontend), and what is done. Read it before starting anything:

    git fetch origin queue
    git show origin/queue:docs/QUEUE.md

Update it there as things move. It is not on `master`, so nothing in the build depends on it.

A branch with no checks has no PR yet: `ci.yml` pushes on `master` and `merge/**` only, and
`e2e.yml` and `ui-e2e.yml` are `pull_request`-triggered, so a push to a lane branch runs nothing
until a PR exists. When a branch shows no checks, read whether a PR exists before reading the
checks - "not started" and "still running" are the same empty page.

**The push and the PR are one step.** The paragraph above describes the empty page; this is the
instruction that keeps it from being empty: open the pull request with the push, or do not push. A
head with no PR has no runs and never will until one exists, so a review line naming that head names
a commit nobody is merging, and `scripts/pr-verdict-gate.mjs` - which reads the PR body and the
pull request's comments - has nothing to compare it against.
