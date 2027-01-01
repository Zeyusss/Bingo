# Commit identity

Every commit on `master` carries **Zeyad  Ali \<dght839@gmail.com\>** as both author and
committer, and a subject that ends in `(#<pr number>)` so GitHub links it to its pull
request.

`scripts/check-commit-identity.js` enforces that in CI and before a push:

```
node scripts/check-commit-identity.js            # origin/master..HEAD
node scripts/check-commit-identity.js <range>
node scripts/check-commit-identity.js --ci       # the range the CI event owns
```

It refuses a commit whose author or committer is not that identity, whose subject does not
end in a PR number, whose body carries a `co-authored-by` trailer, or that names an agent
as an author in its subject or on a trailer-shaped line. Prose may describe how a commit
came to carry the wrong identity; attribution may not claim one.

## The CI gate

`ci.yml`'s `identity` job runs the same check on both events that workflow already handles: a head
that fails it is red before a landing while the merge protocol below is followed, and a commit that
lands anyway is red on master instead of silent. The range is different for each event, and each one
is a range the default above gets wrong:

| event | the range the job reads | what the default would do |
| --- | --- | --- |
| pull request | the merge base of the base branch and the head, up to the head - the commits the pull request adds | refuse a clean head: a pull-request run checks out the merge ref, and its synthetic merge commit is stamped `GitHub <noreply@github.com>` as committer, so `origin/master..HEAD` contains a commit that is never going to land |
| push to `master` | `github.event.before..after`, which is exactly what the push added | read nothing and pass: `origin/master..HEAD` is empty when a fast-forward landing moves master to a commit that is already its tip, and an empty range prints `nothing in ... ok` and exits 0 |
| push that creates `merge/pr-<n>` | the merge base with master, up to the head - the cut's own commits | `before` is all zeros for a branch the push created, so there is no previous tip to measure from |

The check resolves those ranges itself, as `--ci`, rather than a shell expression in the
workflow: the range and the rules stay in one file with one spec, and a range it cannot resolve
exits 2 rather than reading something else and passing. The pull-request range is the one
`pr-verdict.yml` reads, fetched to the same two ref names, so both gates judge the same commits.
An empty range is exit 2 in `--ci`, whatever the event. The default prints `nothing in ... ok`,
because a lane with nothing to push has nothing to answer for; a gate on a runner that resolved no
commits has measured nothing, and reporting that as clean is the sentence the script's own header
says exit 2 exists for. The push that creates `master` is where this happens - `before` is all zeros
and the merge base with master is the tip - so that one run goes red on a range it could not read.
`tests/unit/commit-identity-gate.spec.ts` holds both halves - that the job is in the pipeline, and
that each event's range reads the commits it claims, including the empty one.

**Why a job of its own.** A step inside `main` would reach the check only after `npm ci`, a Prisma
generate, a Redis install, the unit suite and lint, so a head that failed any of those would leave
its identity status unknown rather than clean - the argument that moved `typecheck` out into its own
job. Not inside the `verdict` job either: `pr-verdict.yml` runs on a pull request only, and never on
a push, so the landing would carry no identity check at all. `verdict` is one of the repository's
required checks, so it blocks a merge until it passes. The cost is one checkout and a few seconds,
with no `npm ci`, because the check is git and node builtins.

**Why the landed range is re-checked.** A fast-forward landing is a push to `master`, and that push
is the only run that tests the sha as master carries it. Checking it there covers the path that put
`67b69abe` on master - a landing whose pull-request run carried no identity step - and it covers a
head pushed straight to master with no pull request at all, which the pull-request range cannot see.
It cannot prevent a landing: nothing on master can undo a push. What it can do is refuse on the
exact commits that landed, so the hole is a red master run rather than a silence, and the commits
stay where they are - the rule on history is forward-only.

**What it does not do.** It does not make itself a required status check. The repository's required
checks are `main`, `typecheck`, `CodeQL` and `verdict` (the `Branches` ruleset is the record, and
`ui-e2e.yml` names them), and adding `identity` to that list is a repository setting, not a file. It would not be what blocks a bad landing in any case. `master` takes a direct push only from a
commit whose four required checks are already green: the `Branches` ruleset requires `main`,
`typecheck`, `CodeQL` and `verdict`, and forbids deletion and non-fast-forward. A cut lands by
updating `refs/heads/master` to the head, which is a fast-forward rather than a merge - the required
checks are evaluated against that sha, which is why a queued `verdict` is waited for rather than
pushed past. What blocks a
bad landing is that protocol, which requires green on the sha that lands - so the job is named
`identity` there.
If `identity` is ever added to the required list, the comment in `ui-e2e.yml` that names the four
has to move with it. The one push it cannot measure is the one that creates `master` itself: `before`
is all zeros, the merge base with master is the tip, and the range between them is empty - so it exits
2 and goes red rather than reporting a range it never read. And it is not a hook:
the push that carries a commit happens before the job that reads it, so the read-back before a push
is still the lane's own step, not something CI has taken over.

## A replay rewrites the committer

`git rebase`, `git cherry-pick` and `git am` re-create each commit rather than moving it. The author
survives from the original; the committer is taken from the machine that ran the replay, and
`/etc/gitconfig` on these boxes says `Instinct Agent`. So a replayed branch arrives with Zeyad as
author and the machine as committer - and `git commit --amend --author=...`, the command this file
used to give, sets the field that was already right.

Amend both fields after a replay, on every commit the replay re-created:

    GIT_AUTHOR_NAME='Zeyad  Ali' GIT_AUTHOR_EMAIL=dght839@gmail.com \
    GIT_COMMITTER_NAME='Zeyad  Ali' GIT_COMMITTER_EMAIL=dght839@gmail.com \
    git commit --amend --reset-author --no-edit

The four variables are not optional. `--reset-author` on its own takes both fields from this
machine's config, so the same amend without them ends with `Instinct Agent` as the author as well - a
worse commit than the one it was meant to fix, and the reason the command above sets all four rather
than showing the flag on its own.

A patch does not preserve the author either, whatever its `From:` line says. Measured on 2026-12-13
on a patch cut from a branch whose `From:` line carried `Zeyad  Ali <dght839@gmail.com>`: `git am`
wrote the author as `Zeyad Ali <dght839@gmail.com>`, one space instead of two, and the machine as
committer - so the check refused both fields on a commit that had been correct before it was shipped
as a patch. A bundle carries the commit object itself and keeps both. The amend above sets both, and
it does not move the patch-id, which is hashed over the diff: an identity or subject amend leaves a
reviewer's patch-id signature standing.

`scripts/check-commit-identity.js` refuses the commit if this is skipped. It refused one on
2026-12-12, which is the gate doing its job - the step above is what keeps it from having to.

## Why this exists

Three commits on `master` carry another machine's git identity rather than the user's:

| sha | author and committer | subject |
| --- | --- | --- |
| `80651d2f` | `Instinct <instinct@localhost>` | shop page: read the shop once per render, not twice |
| `9d23246f` | `Instinct Agent <agent@instinct.com>` | Pin what a refunded row with nothing committed is priced at (row 1378) |
| `5e8c4836` | `Instinct Agent <agent@instinct.com>` | Tell a buyer whose hand payout is owed that it is owed, not that it was refunded |

They were cut on a machine whose git identity was not the user's, shipped inside bundles,
and pushed unchanged. A push preserves the author, so the cutting machine's identity became
the commit's identity. None of them were rewritten: they are history, and rewriting history
needs the user's word.

A second source was structural: merges made through the GitHub merge API are committed by
`GitHub <noreply@github.com>`, and no flag changes that. Merges are therefore made locally
and pushed, which is why the check reads both fields rather than only the author.

## A subject that landed without its PR number

| sha | subject | pull request | patch-id |
| --- | --- | --- | --- |
| `125e2f4a` | `fix(order): a reservation counts the refund it commits, not the whole amount` | #1557 | `09d67d8b` |
| `67b69abe` | `Hand back a refund a chargeback closed, when the dispute is won` | #1632 | `2f792207` |

That subject was amended three times to settle the cut's patch-id, and the PR number was never put
back once the pull request existed - so the check below was run against a subject that carried no
number and passed a commit it would otherwise refuse. It is not rewritten: it is history. The row is
here so `git log` alone is not the only route from the commit to the review that signed it, and so
the next landing reads it as a hole in the check's range rather than as a rule that does not exist.

`67b69abe` landed on 2026-12-13 by fast-forward from a head whose subject was the pull request's own
title. Nothing mechanical refused it: the check was a step a person ran, no workflow named it, and
the push that landed it carried no identity step. That is the hole the `identity` job closes from
both sides - the pull-request range before a landing, and `github.event.before..after` at it.

## The merge protocol

The commit that lands is the branch head, unchanged. No merge commit is cut, so a change never
appears twice on `master`.

1. Verify the head: sha, tree, patch-id, and the diff against the master being merged into
   compared to the branch's own three-dot diff. The patch-id is stable across a replay only while no
   landing since has touched a file the cut edits: the id hashes the diff with its hunk context, so a
   landing in the same file moves it and the verdict has to be re-signed.
   `git log --oneline <old base>..<new base> -- <the cut's files>` says which case you are in before
   the push, and an empty answer is the one that means no re-sign - as a test of the common case, not
   a proof: a rename or a move of a file the cut edits, or a change to how the diff renders, can move
   the id without appearing under the old path. The id you compute after the replay is the verdict.

   **An id names one diff against one base.** The same cut hashed over two different bases gives
   two different numbers - #1740 is `269104f7` as the increment over its parent `fdc4a4e5` and
   `42a86c36` over the merge base `9815a175` - so a bare id does not say which diff was reviewed.
   (#1640 is `ef21d9de` over its pull request's base `f9c7fdf5`; the second number once quoted for
   it no longer exists, because the cut has since landed and its merge base with master is now the
   head itself. An id is only meaningful while the base it names still exists, which is the same
   rule seen from the other side.) Every line, body and message that quotes an id names the base it was computed
   against; a stacked cut quotes the id over the base that will be master when it lands, and
   gives the other number only to say what must not be quoted. A line whose base is not the one
   the gate would recompute over is void before its head is read, which is how five lines had to
   be reissued in one session while every head in them was correct.

   A head that exists only in a lane's working tree is not a head. Lanes hand over a bundle and a
   local sha; only the pusher's ref is real, and a stacked cut's shas change again when the
   commits are rebuilt with their amended subjects. Quote the head the pusher gives back after
   the push, together with the ids recomputed at that ref - never the lane's local head, and never
   a head plus an id that were never seen at the same ref.

   A machine-checked claim is only as good as the line shape the checker anchors on. The verdict
   line must **end** at the hash: `Reviewed-by: <name>, head <sha>` with the patch-id field before
   it, and the provenance - `Tree read at <head> (tree <tree>), merge-base <base>` - on its own
   line underneath. A line that names the id and then carries provenance after it fails as "no
   verdict line in the pull request body", because the pattern anchors the hash to the end of the
   line.
   When the ids differ and the change does not, the subsection at the end of this file says which of
   the two happened and how to tell them apart.
2. Wait for the checks on the PR head to be green, all started after the commit.
3. Run the read-back on `origin/master..HEAD` and require exit 0.
4. Establish that the green run belongs to the sha being merged, which is the invariant every
   landing owes and the only thing steps 4 and 5 are for. Two ways to establish it:
   - **Read it.** Immediately before the landing, read the head at origin and require it to equal
     the sha being merged, then read the check runs on that sha and require the repository's four
     required checks - `main`, `typecheck`, `CodeQL` and `verdict` - and this lane's own `identity`
     read to be completed success on it. The read must establish
     both halves: that the sha merged is the sha at origin, and that the green run is that sha's own.
   - **The push form, which is history rather than a route.** Pushing the same sha to
     `merge/pr-<number>` and waiting for that push run was how the stronger form was taken until
     2026-12-25; a cut now lands by updating `refs/heads/master` to the head, and the read above is
     the form. A push event runs on the exact sha, where a pull-request run can test the merge ref
     instead of the head, so the push form was the stronger one when the commit's own runs were not
     plainly on the sha - forty-seven landings on 2026-12-12 were made by the read alone.
5. Land it: `PATCH /repos/Zeyusss/Bingo/git/refs/heads/master` with `{"sha": "<head>", "force":
   false}`, then delete the branch. `master` moves to that commit - the sha the line named, not a
   rewrite of it, which is the whole point of the route. The landed commit's own run is the push run
   on the new `master` head, which is the record after the fact rather than a gate before it.

Until 2026-12-09 the protocol cut a merge commit and pushed that instead, because a push run was
the only way to get the landing commit tested as itself. It put every change on `master` twice.
Pushing the branch head to `merge/pr-<number>` gets it the same run without rebuilding it.

6. Carry the verdict lines into the message of the commit that lands. The head is the commit `master`
   keeps, so its message is the whole of the audit trail after the pull request stops being read, and
   a message with no verdict line reads months later as a commit nobody signed. Twelve landings on
   2027-01-01 were in that state at once - every one of them signed in its thread, none carrying a
   line - because no step here said the message was where the lines have to end up.

   Append one trailer per lane, `Reviewed-by: <name>, patch-id <full id>`, copied verbatim from the
   comment the lane posted it in, in the order the lanes posted them, and report the comment ids so a
   reader can reach the lane's own words rather than a summary of them. The id is the one recomputed
   at the ref being merged, against the base that will be master; a trailer naming an id that no
   longer resolves to this diff is worse than no trailer, because it claims a signature over
   something else.

   This is a message-only amend, so the patch-id does not move and every `Reviewed-by:` line naming
   the id still holds - which is the reason the lines name an id rather than a head. The head's sha
   does move, so do the amend before the read in step 4, push the amended head, and read the check
   runs on the sha that is actually being merged. The runs on the pre-amend sha are the wrong sha's
   and are not carried over; the extra cycle this costs is the price of the trailer, and it is
   cheaper than a history where the signature lives only in a thread nobody re-reads.


### When a replay moves the patch-id

The id hashes the diff with each hunk's context lines, so a replay onto a `master` that touched the
same files moves it while the change itself is untouched. That is the normal cost of the two files
every landing touches: a cut that edits `ci.yml` or `scripts/guard-manifest.json` will usually need a
fresh line after a replay, and that is a context move - not a defect, and not a re-review.

To tell the two apart when the ids differ, digest the changed lines without their context, each side
against the base that side was actually made on:

    git diff <that side's own base> <that side's own head> | grep -E '^(diff --git|[-+])' | grep -v '^[-+][-+]' | sha256sum

A replay has two bases, the old cut's and the one it was replayed onto, and hashing both sides against
one of them is the mistake that makes an unchanged change look changed. On #1635 the two sides are
`38b4b948`, the cut as first made on `5f43ed7d`, and `f1b1f54f`, the same change landed on `a7d11a8f`,
and both digest to `c791d56a`. The landed side is recomputable by anyone: `git diff a7d11a8f 7a92bb69`
gives the id `f1b1f54f` and the digest `c791d56a`. The earlier side is a record: that head was
force-pushed away when the cut was replayed and is no longer on `master`, so what is left of it is the
id and the digest, not a commit a reader can fetch. The equality therefore rests on a record beside a
recomputable pair, not on two numbers of the same kind.

Getting the base wrong is visible, which is the reason to say it out loud: against `5f43ed7d`, the
base #1635 was first cut on, the landed head `7a92bb69` digests to `3a42dca9`, because that range also
carries #1633 - the landing that touched this cut's files - and #1636 and #1634. A reader who took
that number for a content move would re-review a change that never moved.

Equal digests, each side against its own base, with different patch-ids is a context move: the diff is
the one that was signed, the signature on the diff stands, and the `Reviewed-by:` line is re-issued
naming the new id. Different digests on that basis is a content move, and that is a re-review, not a
re-issue.

That line is the only shape the gate reads, and three fields in it identify what was read: `head`,
`tree` and `patch-id` - with `base` (or `merge-base`) beside them as the field that lets the gate
replay the diff rather than compare a commit. That pair survives a head that moved while the commits
it names are still reachable; a head deleted by a force-push leaves the patch-id as the only shape
that survives, and `docs/WORKFLOW.md` states that choice rule in full. A `Patch-ids:` line, a `Reviewed-by:` line carrying some other field, or a patch-id given
as a prefix is not enforced by `pr-verdict.yml` and will not pass it - the gate recomputes the id from
the merge base itself and compares it whole. Nor is a verdict inside a fence or a four-column
indented block a verdict: the gate strips those before it reads any line.

The digest is a convenience, not a second patch-id. It drops the hunk headers and the context, so it
says nothing about where in the file a change sits, and it keeps the paths and the order the diffs
arrive in. A changed line whose own text begins with `--` or `++` is dropped along with the
`---`/`+++` file headers. And it answers one question only - whether the changed lines are the same
lines. Everything else a reviewer reads, the code around the change and what it now sits next to, is
still the reviewer's.

## The other half of the same rule: what a message may credit

`scripts/check-commit-identity.js` refuses a commit that is not Zeyad's. `scripts/check-attribution-names.js` refuses a record that credits someone else with it: a tool or model name, the editor's name in its own context, a claim that the work was written, generated or produced by an agent, an assistant, a bot or a model, a `co-authored-by` trailer, or the robot emoji.

It runs in CI on the same range the identity gate resolved, and the landing lane calls it once per field it can see and CI cannot - the pull-request title and body, comments, reviews, review comments and the merged message:

    node scripts/check-attribution-names.js --range <a..b>
    node scripts/check-attribution-names.js --field pr-body --file <path>

Each refusal names the field, the rule and the exact substring, so a landing can be fixed without a second read.

What it does not refuse, and this is the part that matters to an author: ordinary technical prose. This repository's data layer is MongoDB, so "a cursor the server closed under it" is accurate and passes; so does the class name `cursor-pointer`; so do the words assistant, agent and bot on their own, which are product vocabulary here. That earlier rule lived outside this repository, so the only account of it here is the one the lane that ran it recorded: it matched the bare word case-insensitively and refused all of them, which cost rewordings that made the record less precise than the code it described. Nothing in this repository can show what it matched, and the sentence above is attributed rather than checked.

It reads the record, not the change: code, comments and test names may name a tool.

## The shape half, before the push

`scripts/check-commit-identity.js` compares every subject in a range against the pull the CI event names, so it cannot run before that pull exists. Its shape half can, and it is the arm `scripts/pre-push-spec-check.mjs` runs first:

    node scripts/check-commit-identity-shape.mjs [<range>] [--allow-missing-pull]

It refuses one that carries two references and one whose reference is not at the end - exit 1 with the commit and its subject, exit 2 when the range cannot be read. **Shape, not truth:** whether the number names the right pull stays this document's post-push gate, and the script says so in its own output so a green there is not read as the whole rule. The rule itself lives in `scripts/lib/commit-subject-shape.js` so a case can drive it without git.

`--allow-missing-pull` is the flag `scripts/pre-push-spec-check.mjs` passes, and it is what the hook runs: with it the subject does not have to end in `(#<digits>)` at all. What is knowable before a push stays checked - at most one reference, and at the end - and the number itself is left to the step where it first exists. A push happens before the pull does, so a hook that demanded the number would refuse every first push, and a hook that refuses every push is one people learn to run with `--no-verify`.

**The exemption is permission to push, not to land.** Nothing at pre-push can tell "awaiting its pull" from "the author left the number out", so it does not try: the number is refused one step later, in four places. `check-body-file-list.mjs --pull` refuses it against the pull a commit names. The `identity` job on a pull request takes `merge-base..head` and requires every subject in that range to end in the event's own pull number - that is the run that stops a landing. On a push that creates `merge/pr-<n>` the same job reads the cut's own commits and requires each subject to end in that ref's `<n>`, which is the place that catches a commit that reached a merge branch without ever passing through a pull request's range. And on `master`, where the event names no single pull, it requires the number to name a pull that exists. The number is still the mapping from a landed commit to its pull; it is checked where it can be true, not dropped.

The relaxation is general, not a setting a lane has to install: `scripts/install-pre-push.mjs` writes a shim that execs the working tree's script, so a checkout that pulls the change gets the relaxed arm with no reinstall. A push that meets the old refusal is a tree older than the landing, not a lane that missed a step.
