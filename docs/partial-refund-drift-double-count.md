# A partial refund counted under a drifted provider id can be counted twice

**Status: accepted, with its bound. The record cannot prove the match, so nothing here suppresses.**

This is the only reachable double count left on the refund path. It was filed as a row with a
candidate fix list; two of those candidates were checked against the record and one of them does
not exist. This note is the answer, so the next reader does not re-derive it.

## The shape

`recordRefundedMinor` counts money that moved, and asks `countedMovementClaim` whether the row
already holds that money. The claim is only reached when the report carries a provider refund id
(`order-refund-record.ts`, the `if (input.refundId)` block): an id-less report never reaches it.

So the double count is not "a refund with no id". It is **the same money reported under a different
id**. The claim looks for a movement carrying that id, finds none, falls to the amount arm, and
there the refusal is:

> An amount below the total can never be proven unique on this order, however well it matches.

A partial refund therefore answers `unproven / amount_below_total` and the count proceeds.

## What the record holds, and what it cannot say

A settled movement is four fields: `refundId`, `amountMinor`, `landedMinor`, `paymentIntentId`.
There is no ordering key on it, so "an ordering rule on the movement's `seq`" was never available;
the row that proposed it has been corrected.

One more fact decides which movements can be matched by amount at all:
`movementCandidatesByAmount` only considers entries whose `refundId` is null, and that is driven
rather than read - the spec hands it two movements of one amount, one named and one not, and gets one
candidate back. A movement written with the provider's id is never an amount candidate, because it
can be matched by identity. So this
double count needs the **first** movement to have been counted from a figure rather than from a
provider refund object, and the **second** report to carry a provider id. That is a narrower shape
than "a partial refund", and it is the shape the first arm of the spec builds.

The second report does carry a payment intent: the case-decision path passes `providerRefundId` and
`order.paymentIntentId`, so the shape is reachable with a payment and with a marker that covers the
single existing movement. That is why the case is worth stating precisely: the refusal fires even
when everything else lines up.

What the record still cannot say is whether the new id is **the same money re-reported** or **new
money of the same size on the same payment**. Two genuinely distinct partial refunds of 2000 on one
payment produce exactly the shape a re-report produces: one existing movement at that amount, on that
payment, covered by the marker. Suppressing on that shape would drop real money off the books, which
is the worse direction on the counting arm: an over-recorded refund blocks a future refund a person
can correct, while an under-recorded one lets the same money go out twice.

Only the provider can settle the question, because only the provider knows how many refunds exist
against a payment. Nothing on the order record does.

**And a local identity cannot settle it either, which is the part worth writing down so nobody
reopens this with the obvious idea.** The tree holds exactly one local refund identity - the
`refund_obligations` row's `refundKey`, per session - and it belongs to the path that mints its own
refund rather than counting one the provider reports. A local id minted when the money is counted
cannot help here, because the second report is the provider's and cannot carry a handle we invented
after the first. A local identity only helps if the drift is inside our own writes; this drift is the
provider naming the same money differently, which is the one case where our id never travels.

So the choice is not between the over-count and the price of a read. It is between two directions of
error, and they are not equal:

- **An over-count refuses a refund that was owed.** The buyer and an admin both see it - the figure
  is on the page and the queue - and it can be undone by a person.
- **An under-count pays a refund twice.** That is money out of the account, and it is not undoable.

Over-count is the safe error and under-count is not, so the count stays as it is and the drift is
accepted deliberately rather than for convenience. A provider read on the count path would also be a
read that can fail, and an unreliable count on a money path is worse than a bounded over-count.

## The bound

- Each drifted report adds the full amount again, and nothing caps the add on the money-moved arm.
  So the bound is not "twice the money that moved", which an earlier version of this row claimed: a
  third drifted report adds a third time, and the only ceiling is how many distinct ids the provider
  reports for one payment.
- Below the order total the count is silent: no refusal, no log line, no case event.
- At or past the order total the write is still recorded - driven: an order of 5,000 already carrying
  4,000 takes a second 2,000 report to 6,000, with the increment the code actually writes, and the
  outcome reports `overTotal`.
- **The loud end is NOT measured, and this note must not be read as saying it works.**
  `case-decision.ts:2618` has an `overTotal` branch whose body contains a warning and a
  `refund_over_total` case event, but a drive on the running stack took a 60,000 decision against a
  50,000 order and wrote **no** over-total event, before and after the settle. The branch exists;
  whether it fires is not established, and the fix that makes the decision path refuse above the
  remaining refundable total is `todo-01MAC6H2TKD2NZVVM9MJM3R1HX`. **This sentence is rewritten when
  that fix has a shape, not before.** So today the loud end is intended and unproven, and the quiet
  end is a partial that a person has to notice for themselves.

## What would close it properly

Either of these, and neither is in the record today:

- a stable refund identity that survives the drift, so the second report names the same money;
- a provider read on the count path, asking how many refunds exist against the payment intent.

## What this note is pinned by

`tests/unit/partial-refund-drift-double-count.spec.ts` holds the arms that make the decision
checkable: a partial below the total with a single same-payment candidate stays `unproven`; the same
shape at the full total proves by payment and is suppressed; a report that carries the movement's own
refund id proves by id and is suppressed; the id-less report is pinned as never asked; and the two
readings this note used to state are now driven - the amount arm ignoring named movements, and the
money-moved write adding past the total with no clamp. Delete the refusal and the first arm reds.
