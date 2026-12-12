# Commit identity

Every commit on `master` carries **Zeyad  Ali \<dght839@gmail.com\>** as both author and
committer, and a subject that ends in `(#<pr number>)` so GitHub links it to its pull
request.

`scripts/check-commit-identity.js` enforces that before a push:

```
node scripts/check-commit-identity.js            # origin/master..HEAD
node scripts/check-commit-identity.js <range>
```

It refuses a commit whose author or committer is not that identity, whose subject does not
end in a PR number, whose body carries a `co-authored-by` trailer, or that names an agent
as an author in its subject or on a trailer-shaped line. Prose may describe how a commit
came to carry the wrong identity; attribution may not claim one.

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

That subject was amended three times to settle the cut's patch-id, and the PR number was never put
back once the pull request existed - so the check below was run against a subject that carried no
number and passed a commit it would otherwise refuse. It is not rewritten: it is history. The row is
here so `git log` alone is not the only route from the commit to the review that signed it, and so
the next landing reads it as a hole in the check's range rather than as a rule that does not exist.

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
2. Wait for the checks on the PR head to be green, all started after the commit.
3. Run the read-back on `origin/master..HEAD` and require exit 0.
4. Establish that the green run belongs to the sha being merged, which is the invariant every
   landing owes and the only thing steps 4 and 5 are for. Two ways to establish it:
   - **Read it.** Immediately before the landing, read the head at origin and require it to equal
     the sha being merged, then read the check runs on that sha and require `main`, `typecheck`,
     `CodeQL` and `verdict` each to be completed success on it. The read must establish both halves:
     that the sha merged is the sha at origin, and that the green run is that sha's own.
   - **Push it.** Push that same sha to `merge/pr-<number>` and wait for the push run on that branch
     to be green. A push event runs on the exact sha, where a pull-request run can test the merge
     ref instead of the head, so this is the stronger form when the commit's own runs are not
     plainly on the sha. It is redundant when they are, and forty-seven landings on 2026-12-12 were
     made by the read alone.
5. Fast-forward `master` to that sha and delete the branch. `master` only ever moves to a commit
   that was green as itself.

Until 2026-12-09 the protocol cut a merge commit and pushed that instead, because a push run was
the only way to get the landing commit tested as itself. It put every change on `master` twice.
Pushing the branch head to `merge/pr-<number>` gets it the same run without rebuilding it.
