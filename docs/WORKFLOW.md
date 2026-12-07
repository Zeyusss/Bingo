# How work lands in this repo

## Identity

Everything that lands is Zeyad's work and reads that way.

    Zeyad Mohamed Ali <dght839@gmail.com>

Every commit is authored and committed under that identity. No Co-authored-by, no Generated-by,
no tool or assistant named in code, comments, docs, file names, branch names or commit messages.
If a tool sets a different identity, fix it before you push.

A patch carries its author in its `From:` line, and `git am` honours that line rather than the
repository's config. So every patch applied to this repo is re-authored to the identity above
before it is pushed, and the tree is shown unchanged across the amend: `git am` then
`git commit --amend --author="Zeyad Mohamed Ali <dght839@gmail.com>" --no-edit`, or the equivalent
`git commit-tree` replay when a series needs all of its commits rewritten at once. Check the author
on every branch you touch, not only the one in hand - a branch's commits stay on its PR page after
a squash merge.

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

## What "green" means

- lint, build and typecheck always run.
- Tests run where a test target exists. Today only auth-service has one, and it asserts nothing
  (audit row 474). `npx nx affected -t lint test build` is not a test gate until real targets exist.
- Do not report a PR as tested because an empty suite passed.

## Never

- Never push to `master` directly. Never force-push.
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
