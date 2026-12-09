# Commit identity

Every commit on `master` carries **Zeyad Ali \<dght839@gmail.com\>** as both author and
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

## The merge protocol

1. Verify the head: sha, tree, patch-id, and the merge diff against the master being merged
   into compared to the branch's own three-dot diff.
2. Wait for the checks on the PR head to be green, all started after the commit.
3. Merge locally with `GIT_AUTHOR_NAME`, `GIT_AUTHOR_EMAIL`, `GIT_COMMITTER_NAME` and
   `GIT_COMMITTER_EMAIL` all set to the identity above, subject `<pr title> (#<pr number>)`.
4. Run the read-back on `origin/master..HEAD` and require exit 0.
5. Push the merge commit to `merge/pr-<number>`, wait for CI green on that branch, then
   fast-forward `master` to that exact sha and delete the branch. `master` only ever moves
   to a commit that was green as itself.
