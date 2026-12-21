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
`movementCandidatesByAmount` only considers entries whose `refundId` is null. A movement written with
the provider's id is never an amount candidate, because it can be matched by identity. So this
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
against a payment. Nothing on the order record does, and a count path that asked the provider on
every partial would turn a local decision into a network round trip for a case that is rare.

## The bound

- Each drifted report adds the full amount again, and nothing caps the add on the money-moved arm.
  So the bound is not "twice the money that moved", which an earlier version of this row claimed: a
  third drifted report adds a third time, and the only ceiling is how many distinct ids the provider
  reports for one payment.
- Below the order total the count is silent: no refusal, no log line, no case event.
- At or past the order total the write is still recorded, and the caller logs a warning and creates
  a case event naming the order, the amount and the figure it is now at. So the loud end of this is
  visible to a person; the quiet end is a partial that a person has to notice for themselves.

## What would close it properly

Either of these, and neither is in the record today:

- a stable refund identity that survives the drift, so the second report names the same money;
- a provider read on the count path, asking how many refunds exist against the payment intent.

## What this note is pinned by

`tests/unit/partial-refund-drift-double-count.spec.ts` holds the three arms that make the decision
checkable: a partial below the total with a single same-payment candidate stays `unproven`; the same
shape at the full total proves by payment and is suppressed; and a report that carries the movement's
own refund id proves by id and is suppressed. Delete the refusal and the first arm reds.
