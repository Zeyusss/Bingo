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
- CI refuses it too. `ci.yml`'s `identity` job runs the same script on the range a pull request would
  land and on the range a push landed: a head that fails it is red before a landing while the merge
  protocol is followed, and a commit that lands anyway is red on master instead of silent
  (`docs/commit-identity.md`). It is not one of the branch's required checks, so it is the protocol
  that refuses the landing, not the check. That job reads the push, so it runs after the commit has
  been sent: it is not a substitute for the read-back above.
- A machine's git config is not your identity. `/etc/gitconfig` here says `Instinct Agent`, so set
  the four variables on the commit itself:

      GIT_AUTHOR_NAME='Zeyad  Ali' GIT_AUTHOR_EMAIL=dght839@gmail.com \
      GIT_COMMITTER_NAME='Zeyad  Ali' GIT_COMMITTER_EMAIL=dght839@gmail.com \
      git commit -m 'Fix the COD commission row (#1234)'

- A replay rewrites the committer. `git rebase`, `git cherry-pick` and `git am` re-create the commit
  with this machine's config as the committer while the author survives, so a branch replayed here
  arrives with Zeyad as author and `Instinct Agent` as committer. `--author=` alone does not fix it.
  After any replay, amend both fields back before the push:

      GIT_AUTHOR_NAME='Zeyad  Ali' GIT_AUTHOR_EMAIL=dght839@gmail.com \
      GIT_COMMITTER_NAME='Zeyad  Ali' GIT_COMMITTER_EMAIL=dght839@gmail.com \
      git commit --amend --reset-author --no-edit

  The four variables are not optional. `--reset-author` on its own takes both fields from this
  machine's config, so `git commit --amend --reset-author` with nothing set makes the author
  `Instinct Agent` too - worse than leaving the commit alone, because the author was the field that
  was right.

  `node scripts/check-commit-identity.js origin/master..HEAD` refuses the machine committer and
  prints that command, so the stop is loud - but it is a stop, and the step above is what keeps a
  replay from arriving wrong at all.

The account carries two spaces there, and `scripts/check-commit-identity.js` compares the name
character for character. Copy the line above; do not retype it.

## Landing

- Branch per change. Never push to `master`. Never force-push, except on the branch of a pull
  request that lane opened: a replay after master moved, or a fix a reviewer asked for, rewrites that
  branch, and the new head reaches the pull request with
  `git push --force-with-lease=<branch>:<the exact prior head> origin <branch>`, named against the
  head it expects to replace so a head the lane has not read is refused rather than overwritten.
  Never against `master`, never against `merge/**`, never a branch another lane is working - two
  lanes routinely work one pull request's branch, so the exception is the branch of a pull request
  you opened, not a branch you happen to have checked out - and never by a reviewer or a lander.
  Without that exception the rule asks a lane to break it quietly or to open a second pull request
  for one change.
- One change per PR, and master gains one commit per change: the reviewed commit itself. No merge
  commit, so a change never appears twice on master.
- One PR merges at a time, in order.
- Nothing merges without an APPROVE verdict and green checks on the head being merged.
- The reviewed head lands unchanged, by updating `master` to it:

  1. the branch head is the commit to land, unamended;
  2. read the newest `verdict` run at that head, by start time, and the gate's other required checks,
     and require them completed success - the newest run, because a stale failure from before the
     line sits beside it in the same list;
  3. run `node scripts/pr-verdict-gate.mjs --body-file <body> --head <head> --head-tree <tree>
     --base <merge base> --commits-file <file> --require-signatures 2` and require OK. The number is
     part of the command: every cut here carries two verdict lines, money and security plus an
     independent reviewer, the gate's own default is two, and a flag with nothing after it is refused
     rather than read as a default. It compares the diff the reviewer signed with the diff about to be
     merged, file for file and line for line, which the merge call itself does not do;
  4. land by updating the ref to the head itself:
     `PATCH /repos/Zeyusss/Bingo/git/refs/heads/master` with `{"sha": "<head>", "force": false}`.
     A ref update is not a merge and rewrites nothing, so the commit that lands is the commit that was
     signed: the sha `master` carries is the sha the two lines name. `force: false` is a fast-forward
     check: it refuses an update that would overwrite work, which is what happens when `master` moved
     under the branch. A branch that moved after the line was posted is not refused - the named sha is
     what lands, which is why the sha has to be the signed one. The hazard in this direction is the
     reverse: landing the signed sha when the branch has moved past it leaves the later commits on the
     branch and not on `master`;
  5. read the committer back - author and committer both `Zeyad  Ali <dght839@gmail.com>` - prove the
     landing, and report the new master sha with the row it closes: a landing that is not reported is
     a row that stays open, and the row is how the next lane knows the work is done (the register is
     a hint, not a source of truth - see the register note below).

  The merges API is the route this document used to name, and it rewrites. Measured at #2682: the head
  `b0d8dc29` carried tree `4cdf6a959a` and landed as `8784c4f7` with the same tree and the same parent,
  so `master` carried a commit no signature named - and because the base had not moved, the tree still
  matched, which is exactly what a gate comparing trees cannot catch. `GitHub <noreply@github.com>` with
  a gpgsig is an API landing. The author's own identity means only that the commit was written under
  the author's identity - a ref update and a rewrite before the line both produce it - so the committer
  tells you how a commit was made, and the sha is what proves the landing. Whether that landing ran as
  `rebase` or `squash` is not recorded anywhere, and both produce
  one single-parent commit carrying the head's tree, so nothing here claims which of the two it was.
  Prove a landing from `master`'s own objects: `git diff origin/master <head>` empty, the new lines
  read out of `git show origin/master:<path>`, and `git patch-id --stable` as corroboration.
- If `master` moved under the branch, rebase the branch and let the replay rule below decide whether
  the line survives; it names the test and what the test cannot answer. A rebase before a line is
  free, a rebase after one is a reissue.
- A merge call can be refused with `Required status check "verdict" is queued` when the body was
  edited after the line was posted, because editing the body re-queues the verdict run. The
  repository requires four checks on `master` - `main`, `typecheck`, `CodeQL` and `verdict` - so a
  queued one blocks the merge. From the outside it reads as a pull with a posted line that will not
  merge for a reason that looks like a missing review, so read the check runs before looking for a
  reviewer. Two instructions, not one:
  1. wait for the newest `verdict` run on that head to complete green - newest by start time, because
     a stale `completed/failure` from before the line sits beside the new run in the same list;
  2. then retry the merge pinned to the same sha.
  Do not retry into a queued check: a merge call against a check that has not finished cannot tell
  you the head is green. Do not move the head to make the refusal go away - moving it queues a fresh
  `verdict` run on the new sha, and if the move changes the diff it voids the line as well, so it is a
  worse outcome than waiting: wait for the newest run on that head and retry pinned to the same sha.
- The push route - pushing the sha to `merge/pr-<n>`, waiting for that push run, fast-forwarding
  `master` - is not a route any more: a direct push is taken only from a commit whose four required
  checks are already green, so a cut lands by updating `refs/heads/master` to the head. What survives
  of the push route is the run: `ci.yml` still runs on `master` and on `merge/**`, and the push run on
  the new master head is the record after a landing.
- The subject of the commit that lands ends with the pull request's number and carries no trailers; the
  body carries the description of the change. His name is on the commit as its author and committer
  identity, not a field in the subject. The signatures are comments on the pull, and `pr-verdict.yml`
  reads the body and
  the comments in one pass and refuses a line that does not resolve to the diff, so the gate is the
  record of what was signed. There is no amend for trailers: it moves the head, the runs on the
  pre-amend sha are not the merged sha's, so it costs a whole check cycle for a copy of a line the gate
  already gates on. The rule that amend was there for still holds, and it is why a moved head is not
  automatically a lost signature: a verdict line names the diff and not the head, so a message-only
  amend would not void one - the landing simply does not use one. `docs/commit-identity.md` step 6 has
  the reasoning.

  This paragraph and the merge instruction above it used to disagree. That one said a moved head
  invalidates the line and it has to be re-issued at the new head, thirteen lines away from this one,
  and a hand reading it while deciding whether a move means a re-sign had to pick. The expensive
  reading won: one pull this afternoon moved its head five times after the first cut - one re-cut
  answering a refusal, two message amends, and two pure re-parents. The line survives a re-parent,
  because the patch-id does not change, and one lane's re-read after a re-parent cost it nothing: what
  it found was two typecheck errors the re-parent had not introduced, which the cut could not have
  landed with anyway. A re-read is still worth taking when the base moved into code the cut depends
  on - another lane's re-parent there did cost it a re-posted signature, and that is the case to watch
  for rather than the move itself. A moved head that leaves the diff alone needs no new line; only a
  content move does, and `docs/commit-identity.md` step 1 is where the base-and-id rule that makes it
  so is written.
- A replay keeps the reviewer's patch-id only if no landing since has edited a file the cut edits.
  The id is hashed over the diff with its hunk context, so a landing in the same file moves it and the
  verdict has to be re-signed. `git log --oneline <old base>..<new base> -- <the cut's files>` answers
  it before the push: empty means the replay is a zero-signature move, anything else means a re-sign
  is coming and the lane says so when it reports the new head. The list is a test, not a proof - a
  landing that renames or moves a file the cut edits, or one that changes how the diff renders
  (`.gitattributes`, whitespace settings), can move the id without appearing under the old path. So
  the id you compute after the replay is the verdict; an empty list only tells you which case you are
  probably in.
- The id moves on a replay that landed in the same files without the change moving, and that is the
  normal cost of `ci.yml` and `scripts/guard-manifest.json`: the id hashes context, and nearly every
  landing touches one of them. Equal content digests, each side against its own base, with different
  ids is a context move - the signature on the diff stands and the line is re-issued at the new id -
  not a re-review, and hashing both sides against one base is what makes it look like one.
  `docs/commit-identity.md` has the command, the measurement and what it cannot answer.
- Why a merge commit existed until now: `ci.yml` runs push CI only on `master` and `merge/**`, and a
  pull-request run tests the merge ref rather than the head. The old protocol therefore cut a fresh
  merge commit and pushed that to `merge/pr-<n>` so the landing commit would have a run of its own,
  and that put every change on master twice. Pushing the branch head to the same branch gets it that
  run without rebuilding it. Do not reintroduce the merge commit.

- After the merge, read the push run on the new master head. Green or red, it is the record, and a
  red master is reported at once, not left for the next agent to find.

Check: the sha `master` carries is the reviewed head - a ref update makes that exact, and a tree
match alone cannot tell a rewritten commit from the signed one. A ref update lands the sha the line
named, which is the branch head when the line was posted and need not be the branch head when it
lands. Then the tree `master` carries equals the reviewed head's tree, the landing commit's changed
lines match the reviewed diff file for file, and the push run on the new master head is green or
reported red. `git log --format=%p` shows one parent,
so the commit that landed is not a merge commit - true of both routes, and the reason it is not the
thing to check.

Two things this rule rests on:

- `master` takes a direct push only from a commit whose four required checks are already green: the
  `Branches` ruleset requires `main`, `typecheck`, `CodeQL` and `verdict` and forbids deletion and
  non-fast-forward. A cut lands by updating `refs/heads/master` to the head, which is a fast-forward
  and not a merge. A merge commit is not the hazard: the merges API does not create one when
  `merge_method` is `rebase`, and #2682 has one parent. The hazard is a rewritten commit, which that
  route does land - a new sha carrying the signed tree, which the gate's tree comparison accepts.
- `e2e.yml` and `ui-e2e.yml` run on a pull request and on a push to `master`, not on `merge/**`, so
  the e2e coverage of the landing tree before it lands is the pull-request run. That run tests the
  merge ref, and its tree equals the head's because the rebase merge refuses a conflict rather than
  resolving one - so the landing tree is the reviewed tree or the landing does not happen. After
  `master` moves, the push run on `master` tests the landing sha itself.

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

- A private message is cited, never quoted, in anything that reaches this repository or a pull
  comment. A citation is when and where it was said - the date and the channel - with the message id
  added only where the reader can use one; the reader does not need the words. That covers a pull
  request body, a commit message, a comment, a doc and a note attached to a rule: the quote is the part
  that cannot be taken back.
- Touch only the faulty line. Pin the current behaviour with a test before you change it.
  A cut that adds or changes a spec runs the five registers that count specs before it goes up - they
  compare tables against the tree, so the cut's own new spec is what moves them, and two of the five run
  only inside `npm run test:unit`. `docs/gates-before-a-cut.md`, "The registers that count specs".
- Nothing is paid for without Zeyad's explicit yes. That covers purchases, plans, and any dependency
  upgrade that costs money.
  The first version of this line said "dependency upgrades" without qualification, which read as
  requiring his yes for a free security patch: the rule was tightened by mistake there, and this
  corrects it rather than extending it. The clarification is the coordinating agent's, not his words.
  His instruction of 24 November 2026, given on WhatsApp while discussing freelance-platform setup
  fees, was that nothing should be paid for. The message is cited rather than quoted because this
  repository is public and those words are his to publish. The broad reading of this rule, that it
  covers every purchase, plan and paid upgrade, is inferred from that message rather than recorded as
  a general rule; the qualifier above narrows only what that inference must not swallow, and nothing
  that could spend money is looser than it was.
- Bingo first. Noor waits unless he says otherwise.
- No agent spawns another agent.
- Every task ends with a short handoff written where the next agent will look: the PR conversation
  for a change. Not a file in the tree (`docs/WORKFLOW.md`, "Never"), and not only in chat.

Check: none mechanical. A missing handoff is visible on the PR, a payment without his yes is
visible on the statement, and a private message quoted rather than cited is visible in the text that
carries it.

## Pushing

- Never `git push HEAD:<branch>`. Name the sha. After a checkout, a cherry-pick or a failed
  rebase, `HEAD` is whatever happens to be checked out, and a push of it is a push of an accident.
  On 22 Dec that pushed master over a pull's branch, and GitHub closed the pull at zero changed
  files. The recovery was possible only because the patch-id of the rebuilt cut was identical: the
  patch-id is the thing to compare, and a rebuilt cut that produces a different one is a different
  change wearing the same name.

Check: none mechanical. A pull whose creation time is later than its commits is the trace to look
for.
