# AGENTS.md

Read this before you touch this repo. These are rules, not advice, and every one says how it is
checked. Where nothing can check a rule, the file says so instead of pretending.

The long form is `docs/WORKFLOW.md` and `docs/commit-identity.md`. If this file and those disagree,
one of them is wrong, and it is fixed in the same PR that changes the rule.

## Commit identity

Every commit pushed here carries Zeyad's identity in both fields, exactly:

    Zeyad  Ali <dght839@gmail.com>

Two spaces between the names. That is the account's spelling, not a typo.

- Author and committer both, on every commit. No merge commit is ever created (see Landing),
  so there is no exception to carry.
- No `Co-authored-by`, no `Generated-by`, and no tool or assistant named anywhere in the message.
- The subject ends in the PR number: `Case refund: the close that pays nobody is offered (#1254)`.
- Read both fields back before every push, and refuse the push if either is wrong:

      git log --format='%an <%ae> | %cn <%ce> | %s' origin/master..HEAD
      node scripts/check-commit-identity.js origin/master..HEAD

  The script exits non-zero on the wrong identity, a subject with no `(#<n>)`, a `co-authored-by`
  trailer, or a tool named as an author. It is the gate; the `git log` read is how you see the two
  fields it is judging.
- A machine's git config is not your identity. `/etc/gitconfig` here says `Instinct Agent`, so set
  the four variables on the commit itself:

      GIT_AUTHOR_NAME='Zeyad  Ali' GIT_AUTHOR_EMAIL=dght839@gmail.com \
      GIT_COMMITTER_NAME='Zeyad  Ali' GIT_COMMITTER_EMAIL=dght839@gmail.com \
      git commit -m 'Fix the COD commission row (#1234)'

The account carries two spaces there, and `scripts/check-commit-identity.js` compares the name
character for character. Copy the line above; do not retype it.

## Landing

- Branch per change. Never push to `master`. Never force-push.
- One change per PR, and master gains one commit per change: the reviewed commit itself. No merge
  commit, so a change never appears twice on master.
- One PR merges at a time, in order.
- Nothing merges without an APPROVE verdict and green checks on the exact sha that lands.
- The reviewed head lands unchanged:

  1. the branch head is the commit to land, unamended;
  2. push that same sha to `merge/pr-<n>` as well. That is a push event, which `ci.yml` runs on, so
     CI runs on the exact sha that will land - not on a pull-request merge ref, and not on a
     rebuilt commit;
  3. when the push run on that sha is green, fast-forward `master` to the same sha;
  4. delete `merge/pr-<n>`.

  If master moved under the branch, rebase the branch, which makes a new sha, and run steps 2-4 on
  that one. A sha that did not itself pass never lands.
- Why a merge commit existed until now: `ci.yml` runs push CI only on `master` and `merge/**`, and a
  pull-request run tests the merge ref rather than the head. The old protocol therefore cut a fresh
  merge commit and pushed that to `merge/pr-<n>` so the landing commit would have a run of its own,
  and that put every change on master twice. Pushing the branch head to the same branch gets it that
  run without rebuilding it. Do not reintroduce the merge commit.

- After the merge, read the push run on the new master head. Green or red, it is the record, and a
  red master is reported at once, not left for the next agent to find.

Check: the sha on `master` is the branch's reviewed head, unchanged, and that sha has a green push
run on `merge/pr-<n>`. Both are on the commit page, and `git log --format=%p` shows one parent, so
the commit that landed is not a merge.

Two things this rule rests on:

- `master` accepts a direct fast-forward push. If branch protection ever requires a pull request,
  that push is refused, and it becomes a decision for Zeyad: do not route around it by merging
  through the API, which stamps `GitHub <noreply@github.com>` as the committer and creates the merge
  commit this rule removes.
- `e2e.yml` and `ui-e2e.yml` run on a pull request and on a push to `master`, not on `merge/**`, so
  the e2e coverage of the landing tree before it lands is the pull-request run. That run tests the
  merge ref, and its tree equals the head's only because this protocol requires a fast-forward.
  After `master` moves, the push run on `master` tests the landing sha itself.

## Review

- Reviewers are read-only: they read, they post a verdict, they do not push. The author fixes its
  own PR.
- The verdict is posted under Zeyad's account, as if he wrote it, because everything in this repo
  reads as his work.
- One of two answers: `APPROVE`, or `CHANGES REQUESTED` as a numbered list of file, line, issue,
  fix, severity.
- Two rounds maximum. After two, the PR goes to Zeyad.

Check: the verdict is a comment on the PR before the merge commit is cut, and the PR's commits
show no push from a reviewer. Nothing mechanical enforces read-only, so a person reads it.

## Evidence

- A PR body is a claim set. State what you measured, not what you inferred, and never a number you
  did not read from its source. Link the run, the file, the line.
- A test that passes for the wrong reason is worse than no test. Name the assertion that carries
  the behaviour, and show it red without the fix.
- A change that reads or writes through a shared door - the Prisma client, Redis, Kafka, an HTTP
  client - is exercised against the real client before merge, not only a fake of it.
- Coordinates from a report written at another commit are not coordinates. Re-verify file and line
  against the current tree before acting on them, and say which sha you re-read.
- The row register (`docs/QUEUE.md` on the `queue` branch, and the audit rows) is a hint. The tree
  on `master` is the truth: a row that says "still open" is a claim to re-check, not a fact.

Check: none of these are mechanical. A reviewer reads the body against the diff and the runs, and
that is the only check there is.

## Working rules

- Touch only the faulty line. Pin the current behaviour with a test before you change it.
- Nothing is paid for without Zeyad's explicit yes. That covers purchases, plans and dependency
  upgrades.
- Bingo first. Noor waits unless he says otherwise.
- No agent spawns another agent.
- Every task ends with a short handoff written where the next agent will look: the PR conversation
  for a change. Not a file in the tree (`docs/WORKFLOW.md`, "Never"), and not only in chat.

Check: none mechanical. A missing handoff is visible on the PR, and a payment without his yes is
visible on the statement.
