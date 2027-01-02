#!/usr/bin/env node
// Guarded writes whose failure nobody notices.
//
// Two rules, because Prisma's plural and singular writes fail differently:
//
//  A. updateMany / deleteMany return a count. Under a state guard or not, a
//     zero match is a silent no-op: the write did nothing and the code carries
//     on as if it had. Row 584's second half was exactly this - a case settle
//     wrote the order where refundStatus "manual_pending", never read the
//     count, and recorded the ledger and the case status anyway. The "or not"
//     is deliberate and was argued for: an unconditional increment whose count
//     is dropped drifts with nothing to show for it, and that is the shape this
//     rule exists to find. Narrowing rule A to writes guarded in `where` would
//     have switched off the finding on retakeCouponUse, which is a real bug.
//
//  B. update / delete return the row, or throw P2025 when nothing matches,
//     which aborts the transaction. The count is not the guard and there is
//     nothing to read. The silent version of that shape is a P2025 caught and
//     swallowed, so rule B looks for a singular write under a state guard in
//     its `where` clause, inside a try whose catch does not rethrow.
//     `return next(error)` in an Express handler propagates the error exactly
//     as `throw` does, and it is the form most of this repo's controllers use;
//     a catch that only logs, or answers with a status of its own, is the
//     swallowed one.
//
//     The guard has to be in `where`, and that is the whole of the rule. `data`
//     is what the write does, not what it requires: a selector-only where plus a
//     state write is an unguarded write that happens to set state, and a P2025
//     on it means the row is gone rather than that it was in another state. This
//     reader used to accept `data` as the guard, which made it wider than this
//     paragraph and produced two findings on orders.ts that nobody could act on
//     - the class of finding that gets dismissed in bulk. Rule A keeps the wider
//     reading; see above.
//
// Advisory by default: prints what it finds and exits 0. `--strict` exits 1
// when an unlisted finding is present. A broken allow-list - an entry that
// matches nothing, or one that matches more than one write - exits 1 either
// way, because that is a configuration error rather than a finding.
//
// Run from the repo root: node scripts/count-guard-check.js [--strict] [--json]
//
// ---------------------------------------------------------------------------
// What counts as a state guard
//
// Not a list of field names. A where clause has two kinds of condition:
//
//   selectors - which rows this is about: the id, a foreign key, a unique key
//               (sessionId, variantKey, couponCode, email, slug). A miss on a
//               selector means the row is gone.
//   guards    - what state those rows must be in: a status, a version, a
//               compare-and-swap value, a timestamp bound, a counter, a lease,
//               a flag. A miss on a guard means the row is there in another
//               state, and the write silently did nothing.
//
// So the where side is read structurally: anything that is not a selector is a
// guard. That is what makes version, lockedAt, password (a compare-and-swap
// hash), stock: { gte: 1 } and deleteMany({ where: { expiresAt: { lt } } })
// visible without naming any of them. Comparisons on a selector - id: { in:
// ids }, productId: { in: purged } - stay selectors: they still only say which
// rows.
//
// The data side has no structure to read, so it is the one place a name is
// used: a write is a state write when its data sets a field named like state
// (status, refund, attempt, version, lock, lease, flag, stock, balance, count,
// an *At stamp) or holds a value that can only be state (a Date, null, a
// boolean, a number, an increment/decrement). A write that changes no state -
// updateMany({ where: { id }, data: { name } }) - is out of scope: a miss
// there leaves a field unchanged rather than a transition unrecorded.
//
// ---------------------------------------------------------------------------
// Scope
//
// Every service's source: apps/*/src and packages. Repo-wide on purpose. The
// first cut scanned only order-service, payment-service and packages/libs, and
// that scope hid both of rule B's real sites and the one write outside it with
// a state consequence (blog-service/controllers/blog.ts, where a deleted
// comment's reports stay PENDING). A gate that cannot see a service is a gate
// with a hole in it; if the rule is worth enforcing it is worth enforcing
// everywhere, and the entries below carry the reasons for the exceptions.
//
// Unconditional writes - no where, or an empty one - are out of scope by
// definition: there is no guard to miss. So is raw SQL ($queryRaw and friends),
// which has no count to read.
//
// ---------------------------------------------------------------------------
// The allow-list
//
// An entry is a deliberate discard of the count, with the reason a reviewer
// needs to tell it from an oversight. Each one is keyed on the file, the
// enclosing function and the exact normalised statement - not on a fragment of
// the where clause. A fragment can be copied: append the same `where` to a new
// call and it inherited the permission, which the review measured. A statement
// plus its function cannot be inherited by a new call at a different site, and
// if the write itself changes the entry stops matching and the check says so
// rather than quietly covering the new shape.
//
// An entry that matches no finding is a dead entry: it reassures a reader about
// a write that is gone, or was never there. An entry that matches two findings
// is ambiguous: one of them is being covered without being read. Both fail the
// run.
//
// An entry also carries a hash of the function it was written about (fnHash),
// because the statement key cannot see the function change around it: a step
// added above the write leaves the statement byte-identical and can still turn
// the reason false. That is how the payment.ts entry survived - the write never
// changed, the Redis TTL extension above it did, and "a miss leaves the old
// window, which is the safe direction" stopped being true while the entry kept
// matching. The hash is taken over the body with comments stripped, whitespace
// normalised and string contents kept: a comment is not a change in behaviour, a
// new step is, and so is a guard value inside the same function - the hole a
// masked hash left open, where role: "admin" could become "seller" in the read
// above a write and the entry stayed green. Only comments are excluded: a
// message is a string and counts like any other value, so editing one inside an
// allow-listed function does make its entry stale. Regenerating is
// `--write-fn-hashes`, which prints every entry it rewrites with the reason it
// is asking about: the acknowledgement is meant to be read, not typed.
//
// A reason that calls the miss safe ("the safe direction", "cannot matter") is
// printed with its function on every run. That is not a failure - some of them
// are right - but it is the shape that hid the payment.ts entry, so the sentence
// and the code go in front of the reader together.
//
// ---------------------------------------------------------------------------
// Known limits, so they are not silent
//
//  - A client that arrives under a name this file does not know (a parameter
//    called `store`, a `const { prisma: p } = deps`) is not followed. `tx` is
//    followed because the transaction callback names it that, and `db` because
//    this repo assigns it from deps.prisma.
//  - A where built into a variable first (`const where = {...}; tx.orders
//    .updateMany({ where })`) is reported as unreadable rather than guessed at,
//    and an unreadable where counts as an unlisted finding.
//  - A count handed to a helper (`if (claimedReminder(stamped))`) counts as read:
//    the result leaves the function and this reader does not follow it. So does
//    `const { count } = await ...`. A write inside a one-line helper whose
//    callers read the result (`const bump = () => prisma.x.updateMany(...)`) is
//    still reported, because the read happens at a call site this reader does
//    not join.
//  - A state write whose field name and value both look like plain data (a
//    string on a field called `note`) is invisible on the data side. The where
//    side does not depend on names.
//  - A client reached through a method alias declared and used on the same line
//    is not followed; one alias per line is.
//  - A write wrapped in a helper that swallows inside the helper is reported
//    only where the helper is, not at its callers: this reader does not join a
//    helper to the places it is called from.
//  - `.d.ts` files and test fixtures are not scanned.
//  - An entry can name a repeated function by its ordinal (`claimAndRestock#1`),
//    and the ordinal is positional: inserting another same-named declaration
//    above renumbers the sites silently. The statement is still part of the key,
//    which is what stops a renumbered entry from covering a write nobody read -
//    so an entry keyed on the ordinal alone would reopen that hole.
//  - A call written inside a string is not found: every mask blanks string
//    contents, so only a call in code or in a template expression is a site.
//    A site inside `${...}` is read against the mask that keeps expressions,
//    because the structural mask has blanked its parens and braces.
//  - A `/` starts a regex in the read mask unless the character before it could
//    end a value (a name, a digit, `)` or `]`). A regex written straight after a
//    name would be read as division, which only costs the balance guard inside
//    that expression, not a finding.
//  - An array destructure is followed to the name at the write's own position in
//    the array literal, using the same read test as the object form. A shape that
//    keeps the count some other way (an index, a helper that unwraps the array, a
//    `$transaction` result passed on whole) is not followed and reports as unread.
//    That is a limit of the reader, not a defect in the write, and it is the first
//    thing to check when a site looks wrongly reported.
//  - Two byte-identical statements in the same function cannot be told apart by
//    an entry, so neither can be allow-listed while both sit in one function.
//    That used to be the case here: `claimAndRestock` in orders.ts held the
//    order path and the cancel path, so the two identical statements could not
//    be told apart and neither was listed. The cancel path's copy now lives in
//    `cancelOrderClaim` in utils/order-cancel.ts, a different function in a
//    different file, so each is listed by its own file and function name.
//    Listing them used to need an
//    entry that names the line as well as the statement, and a line-keyed entry
//    needs a test proving a stale line is a dead entry and does not quietly
//    cover whatever moved into it.
"use strict";

const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { stripComments } = require("./lib/strip-comments");

// Every service's source, plus the shared packages. See "Scope" above.
function defaultRoots() {
  const roots = [];
  if (fs.existsSync("apps")) {
    for (const entry of fs.readdirSync("apps", { withFileTypes: true })) {
      if (entry.isDirectory() && fs.existsSync(path.join("apps", entry.name, "src"))) {
        roots.push(path.join("apps", entry.name, "src"));
      }
    }
  }
  if (fs.existsSync("packages")) roots.push("packages");
  return roots;
}

const PLURAL = new Set(["updateMany", "deleteMany"]);
const SINGULAR = new Set(["update", "delete"]);

// The names a Prisma client is called in this repo. `tx` is the transaction
// callback's parameter; `db` is what the jobs assign deps.prisma to.
const CLIENT_NAMES = new Set(["prisma", "prismadb", "tx", "db"]);

// Keys that say which rows, not what state they are in. A foreign key ends in
// Id or _id (userId, productId, file_id); these are the rest.
const SELECTOR_KEY = /^(?:id|_id|.*Id|.*_id|variantKey|couponCode|discountCode|email|phone|slug|sku)$/;

// The data side's one name-based notion. See "What counts as a state guard".
const STATE_NAME =
  /(?:status|state|stage|refund|attempt|version|lock|lease|flag|frozen|owed|reserved|stock|balance|count|minor|total|amount|price|paid|pending|deleted|default|expires|confirmed|cancelled|canceled|settled|reopened|answered|escalated|decided|sent|seen|hidden|read|unread|active|verified|disabled|enabled)/i;

// Deliberate discards. See "The allow-list" above for what an entry may say.
const ALLOW = [
  {
    rule: "A",
    file: "apps/order-service/src/controllers/order/orders.ts",
    fn: "createOrder",
    stmt:
      'prisma.orders.updateMany({ where: { id: order.id, refundStatus: "unverified" }, data: { refundProviderReportedAt: new Date() }, })',
    reason:
      "Row 4221. A charge.refunded that says the whole amount came back, on a row whose refund list could not be read, is acknowledged and the row is left alone - the guarded state write excludes `unverified` on purpose, because the flag says a person has to look at the payment and settling it here would trade a silent no-op for a silent decision. What the row could not say is that the provider reports the money back, so this write records that in a column of its own and the count is dropped: a zero means another writer moved the row off `unverified` between the read and this write, and whoever owns it now owns the outcome too. Throwing here would turn an acknowledged webhook into a 500 over a fact another writer is already holding, and Stripe would redeliver an event that meets the same flag for ever. A miss loses a timestamp and no money: this write sets no status, no note and no figure. The column is not `refundNote` on purpose - that column is the sentence a person reads as the reason the row is waiting, and the escalation in settle-pending-refund.ts owns it: since row 4378 it selects unverified rows by excluding the one sentence it writes, so a sentence recorded here would stand in front of an operator as the wrong diagnosis until the next pass replaced it. Re-read on 2026-12-31, when the webhook began recording the payment before it answered the event: the function body moved under this entry for the two record-before-marker swaps and for the `claimReleaseFailed` block in its catch, and the guarded write above is untouched by all three - same where, same data, same dropped count - so the hash moved and the reason did not. Re-read on 2027-01-01 for the marker move: `closedDecisionAwaitingWrites` is now assigned before `claimDisputeDecision` instead of after it, so a claim that throws leaves the catch a record to queue. That is an assignment to a local above this write, inside the same closed arm. The guarded statement here is byte-identical - the acknowledgement of a charge.refunded on a row whose refund list could not be read, its where still the order's id and the status the write excludes, its data still the one timestamp, and its count still dropped - so a zero still means another writer moved the row off the status this write excludes between the read and the write. What moved is the function body around the statement, which is why the function and claim hashes moved with it. Re-read on 2027-01-01 for the refund allocation's capacity: the partial-refund branch in this function now caps each order at what the buyer was charged for it - its goods plus the `shippingFeeMinor` copied onto the row - while the figure written to the order's own committed column stops at the goods total, so the delivery share is placeable against the charge without being recorded against the shop. That is arithmetic on the figures this function hands its allocation and its raise, and the guarded statement here is byte-identical: the acknowledgement of a charge.refunded on a row whose refund list could not be read, its where still the order's id and the status this write excludes, its data still the one timestamp, and its count still dropped. A zero still means another writer moved the row off the status this write excludes between the read and the write. The body around the statement moved, which is why the function and claim hashes moved with it. Re-read on 2027-01-02 for row 4376: the settled arm in this same function now refuses an `unverified` row before its raise, and records this same report there in the transaction that would have raised it, so the two arms answer one question the same way instead of one of them settling a row a person is still holding. That is a statement above this write; the guarded statement here is byte-identical - same where, same data, same dropped count - so a zero still means another writer moved the row off the status this write excludes between the read and the write. What moved is the body around it, which is why the function and claim hashes moved with it.",
    fnHash: "3ef89a8162765a02",
    claimHash: "2c043f0e6fd36377",
  },
  {
    rule: "A",
    file: "apps/order-service/src/controllers/order/orders.ts",
    fn: "createOrder",
    stmt:
      'tx.orders.updateMany({ where: { id: order.id, refundStatus: "unverified" }, data: { refundProviderReportedAt: new Date() }, })',
    reason:
      "Row 4376, and the same write row 4221's entry covers one arm down: the provider's report on a row nobody has confirmed yet. The settled arm decides from the charge's refund list, and an empty list settles the charge in full - which is exactly the state an `unverified` row is in - so before this cut the row was raised to the order's whole total and stamped `refunded`, the one status a person was still holding. The raise and the status write are refused now, and this statement is what keeps the refusal from being silence: the report goes on a column of its own, on a where that requires the flag, so this write cannot clear it. The count is dropped for the reason row 4221 gives: a zero means another writer moved the row off `unverified` between the transaction's read and this write, and whoever owns it now owns the outcome - throwing would turn an acknowledged webhook into a 500 over a fact somebody else is already holding, and the provider would redeliver an event that meets the same flag for ever. A miss loses a timestamp and no money: this write sets no status, no note and no figure. It sits inside the transaction the raise would have run in, so the report and the decision not to raise are one commit.",
    fnHash: "3ef89a8162765a02",
    claimHash: "af581e5dc8b2e1ab",
  },
  {
    rule: "A",
    file: "apps/order-service/src/utils/case-decision.ts",
    fn: "settleManualRefund",
    stmt: 'tx.orders.updateMany({ where: { id: orderCase.orderId, refundStatus: "manual_pending" }, data: { refundStatus: "refunded", refundOwedMinor: null, refundSettledBaseMinor: null, refundNote: null, refundNotifiedAt: null, }, })',
    reason:
      "The close that finds the provider has already paid this case in full. Re-read on 2027-01-01 for row 4,439: the data this statement writes now states the refund status through the shared close write (`refundCloseWrite`), so a row whose figure records money that really went back keeps the status that makes it priced instead of being nulled. The where is unchanged, so zero still means the row moved off `manual_pending` between the read and this write; what moved is the status in the data, which is the cut's point. The count is deliberately dropped and the where is why: it pins the row to the status this settle read inside the same transaction, so a zero means the row moved off `manual_pending` between the read and this write - another route owns it now, and its own write is the one that should state the outcome. Throwing here would roll back the case row, its settle event and the buyer's notice for a status another writer already took, and leave the case unsettled on a row that is no longer its own. Nothing is left unexplained by a miss either: the money that moved is on the order's log and its marker, written by whoever took the row. The write is reachable only when the log carries a provider refund that reached the order's total, so it cannot run on a row whose money has not gone back. Re-read on 2026-12-21, when this function began appending the movement a release made to the order's log (`recordRefundMovementIn`): that is a new write on a different model, and this one is untouched - same where, same data, same predicate, and a zero still means the row moved off the status this settle read. Re-read on 2026-12-22, when every comparison of the refund status column went through `stateOf` (row 3605): the guarded statement is byte-identical - same where, same data, same predicate - and what moved is how the values compared above it are normalised, so zero still means exactly what this reason says it means. Re-read on 2026-12-28, when the hand-payout close in this function began stamping `platformFeeKeptAt` on the order it settles (row 4010): that is the sibling close below this one, not this write - the where here is still the status this settle read, the data is still the same five fields, and zero still means the row moved off `manual_pending` between the read and the write. What moved is the function body around it, which is why the hash was regenerated on that move. Re-read on 2026-12-30, when the `settled_after_decision_unpriced` refusal's sentence changed (row 1847): this guarded write is untouched - same where, same data, same dropped count - and what moved is a message in a refusal that returns above it, which is why the hash moved and the reason did not. Re-read on 2026-12-30 for row todo-01MAVQSJWKBE5G4EHB3E20F60P: the drift refusal above it now chooses its sentence from the order's `openCaseId`, and this guarded write is untouched again - same where, same data, same dropped count - so the hash moved and the reason did not, for the same reason as the re-read before it. Re-read once more on 2026-12-30, when that chooser began taking the case as an argument instead of reading it off the order: the refusal above now passes `fresh?.openCaseId`, and this guarded write is untouched a third time - same where, same data, same dropped count. Re-read on 2027-01-01, when the case hand refund gained two things in this function and neither is this write: a refusal above it (a decision larger than the cap the order recorded is refused before `caseHandRefundPrice` prices anything, so the settle that finds the provider has already paid is not reached on such a row at all), and a column beside it in the read the guards use (`refundOwedMinor` is selected with the other figures, because a guard against a column the projection does not select reads undefined and passes). The guarded statement here is untouched - same where, same data, same dropped count - so zero still means the row moved off `manual_pending` between the read and this write, exactly as the reason above says.",
    fnHash: "298706ade1092576",
    claimHash: "1408b258ea1ecdb1",
  },
  
  // RETIRED 2026-12-28: the unattributable arm's cap write is no longer an unread count. It runs in a
  // transaction of its own now and reads its own count, so the write is guarded rather than allowed:
  // a miss means the row moved under the pin, and the arm logs that the refund record did not land -
  // a cap nobody wrote and a cap whose record failed look the same from the response, and that line
  // is what tells them apart. The statement it allowed was
  // `prisma.orders.updateMany({ ... data: { refundStatus: null, ... } })` on the root client, whose
  // count was dropped because a row that moved under the pin kept its own record and the cancellation
  // stood either way. That reasoning still holds for the miss; what changed is that the miss now has a
  // consequence in the log, which is the thing that has to be read. The append this arm briefly
  // carried - a `refund_committed` for the whole cap - came out on review: nothing moved on this arm,
  // so there was no movement to record, and the obligation stays a column figure.
  {
    rule: "A",
    file: "apps/order-service/src/controllers/order/orders.ts",
    fn: "cancelOrder",
    stmt: "prisma.orders.updateMany({ where: refundRecordWhere({ orderId: order.id, statusAsRead: order.refundStatus ?? null, refundedMinor: order.refundedMinor ?? null, refundSettledMinor: (order as any).refundSettledMinor ?? null, }), data: refusedNothingToSend ? nothingOwedRecord() : { refundStatus: \"manual\", refundProviderRefusedAt: null, refundRefusalKind: \"refused_check\", refundProviderState: \"unknown\", refundProviderReadAt: new Date(), ...(refusedQueued.owedMinor === null || !isSendableRefundMinor(refusedQueued.owedMinor) ? { refundOwedMinor: null, refundOwedSource: null, refundSettledBaseMinor: null } : { refundOwedMinor: refusedQueued.owedMinor, refundOwedSource: \"cap\", refundSettledBaseMinor: refusedQueued.baseMinor, }), refundNote: \"The payment provider refused the refund-state request permanently, so the refund needs a person: check the provider before sending anything.\", }, })",
      reason: "The cancel door's arm for a provider whose refund-state CHECK refused to answer permanently. The data writes `manual` with the note that says the check failed, or `nothingOwedRecord()` when nothing is left to send; it writes `refundProviderRefusedAt: null` rather than a stamp, because nothing was refused - no send was attempted, and the stamp is read by `providerRefusedRefund` as the provider having answered that it will not send this refund, which is what tells the buyer the refund failed and the admin the word `manual_refused`. The sibling door onto the same provider answer keeps `refundRefusedByProvider` false for it, and this write now agrees. Re-read on 2026-12-28 when the stamp was removed from this arm: the where is unchanged, the count is still unread, and zero still means the row moved off the status the claim read. Re-read on 2026-12-29, when this function began carrying the provider's last reading to the record write (`refundProviderState` and `refundProviderReadAt`, from the send's own answer or the lost-answer probe). The guarded statement is untouched - same where, same data, same count - and what moved is the function body around it, which is why the hash was regenerated on that move. This cut re-bases the entry once more on 2026-12-29, on the same shape of reason rather than a new one: nothing in the guarded statement moved - same where, same data, same count - and what moved is a read inside the function, the row's refund figure handed to the screen reader it already calls, which is why the function and claim hashes moved with it. The statement itself then moved on 2026-12-29: this arm began writing the provider's reading - `refundProviderState: \"unknown\"` and `refundProviderReadAt` - because the arm exists only because `refunds.list` answered, so a null reading said nobody asked on the one arm whose whole existence is that somebody asked. Same where, same single row, same unread count: the pair is a reading, not a second write, and zero still means the row moved off the status the claim read.",
    fnHash: "b436bb624a571be3",
    claimHash: "2c1ad8ad6a63bda1",
  },
  // RETIRED 2026-12-24, row 1300: this entry was the allowance for the order-side record in
  // decideCase, whose count was dropped. The cut now reads it - `const queuedOrderWrite = await
  // tx.orders.updateMany(...)` and `if (queuedOrderWrite?.count === 1 && queued.owedMinor !== null)`
  // - because the count decides whether the commitment the same transaction appends to the order's
  // log is true. So the write satisfies the rule it was excused from, and the entry is retired
  // rather than lost: the same statement is still guarded on `refundRecordWhere` with
  // `statusAsRead: null` and the two figures the cap was priced from, and a zero still means the
  // order's refund state was already set, or a marker moved while the provider was asked, so this
  // write does not replace another path's answer. The count is now read for a second question -
  // whether the append beside it may run - and a zero there means the append records nothing.
  {
    rule: "A",
    file: "apps/order-service/src/jobs/order-lifecycle.job.ts",
    fn: "confirmDeliveredReceiptsJob",
    stmt:
      "prisma.orders.updateMany({ where: { id: order.id, AND: [unset('deliveryConfirmReminderAttemptedAt')] }, data: { deliveryConfirmReminderAttemptedAt: new Date() }, })",
    reason:
      "The failure path's attempt write. The count is not read because zero means the field was already set, which means another run of this job recorded the attempt for the same order - benign, and the next run's confirm gate sees an attempt either way, so the two outcomes are the same fact. Reading the count would only separate 'recorded now' from 'already recorded' in a log line, and nobody acts on that distinction. The hash moved on 2026-12-13 and this entry was re-read on that move: the reminder sentence in this function now names the order by its short number, and the read above it carries `orderNumber` for that. Neither reaches this write - the where is still the order id with the attempt field unset, the data is still the stamp, and zero here still means only that the attempt was already recorded. The hash moved on 2026-12-20 and this entry was re-read on that move: the run now ends by writing the reminder-failure notice (alertReceiptReminderFailures in ./lifecycle-alerts), and the counts that notice is built from gained `failedSends` and the `stranded` ids beside `failed`. Neither reaches this write. The where is still the order id with the attempt field unset, the data is still the stamp, and zero here still means only that the attempt was already recorded - the notice reads the counters after the loop, never this count, and a run where every attempt was already recorded still says what failed.",
    fnHash: "ac89500c140fe63a",
    claimHash: "64e0807529047038",
  },
  {
    rule: "A",
    file: "apps/order-service/src/utils/order-refund-record.ts",
    fn: "lowerSettledMarkerForFailedRefund",
    stmt:
      "input.tx.orders.updateMany({ where: { id: input.orderId }, data: { refundFailedIds: { push: input.refundId }, updatedAt: input.now ?? new Date() }, })",
    reason:
      "The tombstone-only write: a refund the provider failed before anything counted it has no money to take off, so this write pushes the id that stops it being counted later and reads no count. The where is the order id alone, and that is the point of this entry rather than an omission: the duplicate guard used to sit in the where as NOT: [{ refundFailedIds: { has: input.refundId } }], and Prisma renders that filter with a $ne $$REMOVE guard that excludes documents where the field is absent - which is every order that has never had a refund fail, i.e. the ordinary row. Measured on @prisma/client 6.10.1 against a replica set on 2026-12-16: field absent, the write matched nothing and no tombstone landed; field materialised as [], the tombstone landed. A missing tombstone is not cosmetic - raiseRefundedMinorToTotal refuses an id in refundFailedIds, so a refund the provider failed could raise the marker afterwards, which is the over-count direction. The decision therefore moved into code, from the row this transaction read, the way the raise path above already decides its own refusals, and the count stays unread because a redelivered failure now writes nothing at all rather than writing and missing. Zero would mean the row moved off this id between the read and the write, and the push is a list append a duplicate does not corrupt in any way a reader acts on. The hash moved once more on 2026-12-16 and this entry was re-read: the arm now takes the failing refund's payment and hands it to the movement matcher, which refuses an id-less entry whose payment is not the failure's. This tombstone write is untouched - same id-only where, same push, no figure touched - which is why the entry still stands. The hash moved once more on 2026-12-16 and this entry was re-read: the arm now answers a distinct refusal, unidentified_movement, when an id-less movement of the failure's amount exists but cannot be proven to be its - the candidates ride the refusal so a person can act on them, and the three harmless truths stay on nothing_to_release. This tombstone write is unchanged: same id-only where, same push, no figure touched. Re-read on 2026-12-20, when this cut typed the transaction handle this helper takes: the guarded statement is unchanged - same where, same data, same predicate - so zero still means exactly what this reason says it means; what moved is the type of the handle the write is made on, from `any` to `Prisma.TransactionClient`, which is the cut's point, and the write is now checked against that type instead of against nothing. Re-read on 2026-12-23, when the drift identity began riding the settled movement and the release began dropping it: the guarded statement is unchanged and neither its count nor its where moved, but the function body did,  Re-read again on 2026-12-23, when the release began recording the movement it takes back: the function now appends `refund_unsettled` carrying the movement and the failed refund's id, in the same transaction and through the caller's own client, after the lowering has landed. That is what this entry's write belongs to now - a column that can go down while its log can only go up leaves the nightly replay comparing `orders.refundSettledMinor` against a fold that cannot follow it, and reports a row that behaved correctly as a contradiction. The guarded statement, its where, its data and its count are unchanged; what moved is the function around it, and the append is part of what that function does now. This entry was re-read on that move and its hash regenerated. Re-read again on 2026-12-26, when the refusal began recording itself: the arm that answers `unidentified_movement` now appends a `refund_record_refused` event carrying the candidates, in the same transaction and through the caller's own client, before it returns. This tombstone write is untouched - same id-only where, same push, no figure touched - and zero still means only that the row moved off this id between the read and the write. What moved is the function around it, and that append is part of what the arm does now. Re-read on 2026-12-28, when the movement entry began carrying what the refund itself was for and the release began matching the failure's figure against it: this tombstone write is untouched - same id-only where, same push, no figure touched - and zero still means only that the row moved off this id between the read and the write. What moved is the candidate list above it, which now asks with the figure the failure brings, and the append beside it. Re-read on 2026-12-29, when the failure arm began releasing every order whose entries name the refund rather than only the one in the metadata (row todo-01MA25Y7EWQEKJPA4XJ512K0MA): this tombstone write is untouched - same id-only where, same push, no figure touched, and zero still means only that the row moved off this id between the read and the write. What moved is the value returned beside the figure: the release now reports the amount it took off as well as the marker it leaves, so the caller's line can say what changed and not only what the order records now. Re-read again the same day, when the money lane found that the figure was the amount the call ASKED to take off rather than the amount the row lost: on a marker smaller than the entry the clamp makes the two differ, and the asking figure would have made the caller's line claim an over-release the row never had. This guarded statement is untouched once more - same id-only where, same push, no figure touched - and what moved is that same returned value, which is now `marker - lowered`, the figure the row actually lost.",
    fnHash: "d2e9edcbf0af0348",
    claimHash: "411fbc3cbe70d7db",
  },
  {
    rule: "A",
    file: "apps/admin-service/src/controllers/admin/notifications.ts",
    fn: "markAllNotificationsAsRead",
    stmt:
      "prisma.notifications.updateMany({ where: { receiverId: req.user.id, status: \"Unread\", }, data: { status: \"Read\" }, })",
    reason:
      "Marks the reader's unread notifications read. Zero matches means there were none; the response says the same either way. Re-read on 2026-12-21 when the admin notifications list and its four actions were scoped to the reader instead of the admin set: this write is one of the four, and its where is now the reader's own rows - the same predicate the list shows and the same one the buyer and seller handlers in this file already used. The count stays unread for the same reason it always was: zero means this reader had nothing unread, and the response says the same either way.",
    fnHash: "76f79d45c5ace885",
    claimHash: "ebbe4d5cd051979e",
  },
  {
    rule: "A",
    file: "apps/admin-service/src/controllers/admin/notifications.ts",
    fn: "markAllUserNotificationsAsRead",
    stmt:
      "prisma.notifications.updateMany({ where: { receiverId: req.user.id, status: \"Unread\", }, data: { status: \"Read\", }, })",
    reason:
      "Marks this admin's unread notifications read. A miss means there were none.",
    fnHash: "5fd04356d2ec332c",
    claimHash: "37bc1a7ead69b153",
  },
  {
    rule: "A",
    file: "apps/admin-service/src/controllers/admin/notifications.ts",
    fn: "deleteAllReadUserNotifications",
    stmt:
      "prisma.notifications.deleteMany({ where: { receiverId: req.user.id, status: \"Read\", }, })",
    reason:
      "Deletes this admin's read notifications. A miss means there were none.",
    fnHash: "f9234604202fab57",
    claimHash: "040e0e3421631e09",
  },
  {
    rule: "A",
    file: "apps/admin-service/src/controllers/admin/notifications.ts",
    fn: "deleteAllReadAdminNotifications",
    stmt:
      "prisma.notifications.deleteMany({ where: { receiverId: req.user.id, status: \"Read\", }, })",
    reason:
      "Deletes the reader's read notifications. A miss means there were none. Re-read on 2026-12-21 when the admin notifications list and its four actions were scoped to the reader instead of the admin set: this write is one of the four, and its where is now the reader's own rows rather than every admin's - one admin's click used to take every other admin's read copies off the collection. The count stays unread because a miss still means this reader had none, which is the same answer the response gives.",
    fnHash: "0a93c6e3712f4f81",
    claimHash: "be563aac82850d8d",
  },
  {
    rule: "A",
    file: "apps/admin-service/src/controllers/admin/reviews.ts",
    fn: "resolveReports",
    stmt:
      "prisma.reviewReports.updateMany({ where: { reviewId, reviewType, AND: [unset(\"resolvedAt\")] }, data: { resolvedAt: new Date(), resolvedAction: action }, })",
    reason:
      "Resolves the open reports on a review, guarded on resolvedAt unset. A miss means they are already resolved, which is the end state this wants.",
    fnHash: "19f2e22725cf3773",
    claimHash: "d2675c89e7d75900",
  },
  {
    rule: "A",
    file: "apps/auth-service/src/controllers/auth/addresses.ts",
    fn: "addUserAddress",
    stmt:
      "tx.address.updateMany({ where: { userId, }, data: { isDefault: false, }, })",
    reason:
      "Clears the account's previous default before the new address is created in the same transaction. A miss means no other address was the default. Re-read on 2026-12-20, when this cut typed the transaction callback in this function: the guarded statement is unchanged - same where, same data, same predicate - so zero still means exactly what this reason says it means; what moved is the type of the handle the write is made on, from `any` to `Prisma.TransactionClient`, which is the cut's point.",
    fnHash: "44f5fbf71ce45cb0",
    claimHash: "db3c05382e1ca4a7",
  },
  {
    rule: "A",
    file: "apps/auth-service/src/controllers/auth/addresses.ts",
    fn: "editUserAddress",
    stmt:
      "tx.address.updateMany({ where: { userId }, data: { isDefault: false }, })",
    reason:
      "Clears the previous default before the edited address is written in the same transaction. A miss means no other address was the default. Re-read on 2026-12-20, when this cut typed the transaction callback in this function: the guarded statement is unchanged - same where, same data, same predicate - so zero still means exactly what this reason says it means; what moved is the type of the handle the write is made on, from `any` to `Prisma.TransactionClient`, which is the cut's point.",
    fnHash: "ee4ecfcae6969360",
    claimHash: "c0000304b9374ed6",
  },
  {
    rule: "A",
    file: "apps/auth-service/src/controllers/auth/addresses.ts",
    fn: "setDefaultUserAddress",
    stmt:
      "prisma.address.updateMany({ where: { userId }, data: { isDefault: false }, })",
    reason:
      "Clears the previous default before the new one is written in the same transaction. A miss means no other address was the default.",
    fnHash: "a78c3deb303a2111",
    claimHash: "447acf9245fed7c3",
  },
  {
    rule: "A",
    file: "apps/auth-service/src/controllers/auth/admin.ts",
    fn: "loginAdmin",
    stmt:
      "prisma.users.updateMany({ where: { id: user.id, password: storedHash }, data: { password: hashed }, })",
    reason:
      "Rewrites a password hash on login, conditional on the row still holding the hash this login verified. A miss means the password changed in between, and writing the old hash back would undo it. The hash moved on 2026-12-15, and this entry was re-read on that move: the login now resolves the address with one case-insensitive read, refuses an address that matches two rows, and rewrites a row stored in another form to the normalised one with its own updateMany above this write - conditional on the row still holding the form that matched, and best effort, so a P2002 there cannot refuse a person whose password was right. Neither reaches this write - the where here is still the id and the hash this login verified, the data is still the hash - so a miss still means the password changed in between. Re-read on 2026-12-20 for the admin second factor: the session that used to be minted below this write is now a single-use challenge, and this rehash still runs before it on the same path with the same where (the id and the hash this login verified) and the same data (the hash), so a miss still means the password changed in between. Re-read again on 2026-12-20 for the sealing-key refusal: a deployment whose admin key no longer matches refuses the sign-in between the restriction check and this write, which changes when the write runs and not what it does - the where is still the id and the hash this login verified, the data is still the hash, and a miss still means the password changed in between.",
    fnHash: "d73013f066b3fa87",
    claimHash: "7c6cb00033a1b7d1",
  },
  {
    rule: "A",
    file: "apps/auth-service/src/controllers/auth/seller.ts",
    fn: "loginSeller",
    stmt:
      "prisma.sellers.updateMany({ where: { id: seller.id, password: storedHash }, data: { password: hashed }, })",
    reason:
      "Rewrites a password hash on login, conditional on the row still holding the hash this login verified. A miss means the password changed in between. The hash moved on 2026-12-15, and this entry was re-read on that move: the login now resolves the address with one case-insensitive read, refuses an address that matches two rows, and rewrites a row stored in another form to the normalised one with its own updateMany above this write - conditional on the row still holding the form that matched, and best effort, so a P2002 there cannot refuse a person whose password was right. Neither reaches this write - the where here is still the id and the hash this login verified, the data is still the hash - so a miss still means the password changed in between. Re-read on 2026-12-16 for a row whose verificationStatus this build cannot read: that path answers a named refusal and returns before this write, so it cannot reach it either, and nothing about the where or the data moved. Re-read on 2026-12-17 for the blocked check on that same unreadable-row path: a blocked or deleted seller is now answered with the restriction before the named refusal, because a blocked account is the true fact and the record is not their problem. That is another return above this write, on the same path that already returned above it. The where here is still the id and the hash this login verified, the data is still the hash, and a miss still means the password changed in between. Re-read again on 2026-12-17 for the operator-log move: the console.error on that path now runs before the blocked branch rather than after it, which is a log line and a reordering inside the same branch - both still return above this write, and neither the where nor the data moved.",
    fnHash: "63a89d8d4e9a13f1",
    claimHash: "51611fd62c44af23",
  },
  {
    rule: "A",
    file: "apps/auth-service/src/controllers/auth/user-auth.ts",
    fn: "userLogin",
    stmt:
      "prisma.users.updateMany({ where: { id: user.id, password: storedHash }, data: { password: hashed }, })",
    reason:
      "Rewrites a password hash on login, conditional on the row still holding the hash this login verified. A miss means the password changed in between. The hash moved on 2026-12-15, and this entry was re-read on that move: the login now resolves the address with one case-insensitive read, refuses an address that matches two rows, and rewrites a row stored in another form to the normalised one with its own updateMany above this write - conditional on the row still holding the form that matched, and best effort, so a P2002 there cannot refuse a person whose password was right. Neither reaches this write - the where here is still the id and the hash this login verified, the data is still the hash - so a miss still means the password changed in between.",
    fnHash: "5ea690d93433bc18",
    claimHash: "810b6e6af9b9f7d1",
  },
  {
    rule: "A",
    file: "apps/auth-service/src/utils/logout-sessions.ts",
    fn: "bumpTokenVersionFromCookies",
    stmt:
      "prisma.sellers.updateMany({ where: { id: payload.id, ...guard }, data })",
    reason:
      "Bumps the token version only if it still holds the version this request read. A miss means the session was already ended or the password changed, and the session it was asked to end is dead either way.",
    fnHash: "ac0806f6c24b8627",
    claimHash: "e48eb535d4e88527",
  },
  {
    rule: "A",
    file: "apps/auth-service/src/utils/logout-sessions.ts",
    fn: "bumpTokenVersionFromCookies",
    stmt:
      "prisma.users.updateMany({ where: { id: payload.id, ...guard }, data })",
    reason:
      "Bumps the token version only if it still holds the version this request read. A miss means the session was already ended or the password changed.",
    fnHash: "ac0806f6c24b8627",
    claimHash: "3d6308fdadc23784",
  },
  {
    rule: "A",
    file: "apps/blog-service/src/controllers/blog.ts",
    fn: "deleteBlogImage",
    stmt:
      "prisma.images.deleteMany({ where: { file_id: fileId, OR: [{ shopId }, { products: { shopId } }], }, })",
    reason:
      "Deletes this shop's records for a file already deleted at ImageKit. A miss means the row is already gone.",
    fnHash: "a81b9f27beb222ff",
    claimHash: "e052983a4626fb3f",
  },
  {
    rule: "A",
    file: "apps/chatting-service/src/websocket.ts",
    fn: "createWebSocketServer",
    stmt:
      "prisma.participant.updateMany({ where: { sellerId: person.id }, data: { lastSeenAt: new Date() }, })",
    reason:
      "Presence stamp on the seller's participant rows. A miss means there are none.",
    fnHash: "039d40ee29b86722",
    claimHash: "03ebba3bd4c20dc8",
  },
  {
    rule: "A",
    file: "apps/chatting-service/src/websocket.ts",
    fn: "createWebSocketServer",
    stmt:
      "prisma.participant.updateMany({ where: { userId: person.id }, data: { lastSeenAt: new Date() }, })",
    reason:
      "Presence stamp on the user's participant rows. A miss means there are none.",
    fnHash: "039d40ee29b86722",
    claimHash: "1765c4c3b83117d8",
  },
  {
    rule: "A",
    file: "apps/chatting-service/src/websocket.ts",
    fn: "createWebSocketServer",
    stmt:
      "prisma.participant.updateMany({ where: { sellerId: rawUserId }, data: { lastSeenAt: new Date() }, })",
    reason:
      "Presence stamp when the seller goes offline. A miss means there are no participant rows for them.",
    fnHash: "039d40ee29b86722",
    claimHash: "e381cd95a0c3229c",
  },
  {
    rule: "A",
    file: "apps/chatting-service/src/websocket.ts",
    fn: "createWebSocketServer",
    stmt:
      "prisma.participant.updateMany({ where: { userId: rawUserId }, data: { lastSeenAt: new Date() }, })",
    reason:
      "Presence stamp when the user goes offline. A miss means there are no participant rows for them.",
    fnHash: "039d40ee29b86722",
    claimHash: "95741164c4c87010",
  },
  {
    rule: "A",
    file: "apps/kafka-service/src/services/analytics.service.ts",
    fn: "updateProductAnalytics",
    stmt:
      "prisma.productAnalytics.updateMany({ where: { productId: event.productId, cartAdds: { gt: 0 } }, data: { cartAdds: { decrement: 1 }, lastViewedAt: new Date() }, })",
    reason:
      "Takes one off the cart-add counter, guarded on it being above zero. A miss means it is already zero, and it must not go negative.",
    fnHash: "74a457cb7dfa0550",
    claimHash: "15e64ec68db8bcec",
  },
  {
    rule: "A",
    file: "apps/kafka-service/src/services/analytics.service.ts",
    fn: "updateProductAnalytics",
    stmt:
      "prisma.productAnalytics.updateMany({ where: { productId: event.productId, wishListAdds: { gt: 0 } }, data: { wishListAdds: { decrement: 1 }, lastViewedAt: new Date() }, })",
    reason:
      "Takes one off the wishlist counter, guarded on it being above zero. A miss means it is already zero, and it must not go negative.",
    fnHash: "74a457cb7dfa0550",
    claimHash: "9bbf05dc5b9001e7",
  },
  {
    rule: "A",
    file: "apps/order-service/src/utils/case-decision.ts",
    fn: "write",
    stmt:
      "tx.orders.updateMany({ where: orderMarkClearWhere(input.orderId, input.caseId), data: { fundsFrozenAt: null, openCaseId: null }, })",
    reason:
      "Clears the order's funds mark after this case's release landed: the release write just above reads its count and returns false on a miss, so this branch only runs when the release was this run's. The where matches only while the mark is this case's or unset, so a miss means another case took the order and the mark is already the state that order should be in; nothing after the write reads it and the function returns true either way. The hash moved on 2026-12-10 and this entry was re-read on that move. The function has two directions and this entry is the release one: row 1470 put the two arms the eligibility read refuses on the freeze direction, and the release keeps the where described above, because a refunding decision leaves the order Cancelled and then releases, and refusing that clear would strand every decided case behind a mark nothing can clear. The hash moved again the same day for the freeze direction only - a miss there now reads the order inside the same transaction to say which of the three arms refused it (another case's mark, Cancelled, a refund pending) instead of blaming another case for all three - and the release statement and its where are unchanged by that read. Re-read on 2026-12-20, when this branch typed the transaction callback in this function (row 3317): the guarded statement is unchanged - same where, same data, same predicate - so zero still means exactly what this reason says it means; what moved is the type of the handle the write is made on, from `any` to `Prisma.TransactionClient`, which is the cut's point.",
    fnHash: "2e02826a077ca78d",
    claimHash: "ea6bd4360a52364a",
  },
  {
    rule: "A",
    file: "apps/order-service/src/utils/coupon-claim.ts",
    fn: "retakeCouponUse",
    stmt:
      "prisma.coupon_user_usage.updateMany({ where: { couponId, userId, count: { lt: held } }, data: { count: { increment: 1 } }, })",
    reason:
      "Bounded by the rows that justify a use: the allowance is read from the redemption and claim rows first, and this write only lands while the stored count is below that number, so a repeated call for the same use adds nothing and the count cannot be pushed above the rows behind it. A miss is still harmless - an absent allowance document is seeded from the buyer's redemption rows on the next claim. Re-read on 2026-12-20, when this cut typed the handle this function takes as `Prisma.TransactionClient` rather than `any`: the guarded statement is unchanged - same where, same data, same predicate - so zero still means exactly what this reason says it means; what moved is the type of the handle, and the function around it was split so the transaction-taking path and the root-client path are two functions rather than one with a flag.",
    fnHash: "da4bacc140fe0619",
    claimHash: "228c77e6cea3c3e2",
  },
  {
    rule: "A",
    file: "apps/admin-service/src/controllers/admin/seller-retirement.ts",
    fn: "retireSeller",
    stmt:
      "tx.products.updateMany({ where: withProductNotDeleted({ shopId: seller.shop.id, }), data: { isDeleted: true, deletedAt: opts.purgeProducts ? when : null, }, })",
    reason:
      "The hide is idempotent: the write hides this shop's live products, so zero matches means every product was already hidden and hiding again would change nothing. No caller can be wrong about that. The restore half of retirement is in controllers/admin/sellers.ts, restoreSeller, and it was a defect there and is fixed - it reads its count (sellers.ts:403) - so it is not listed here.",
    fnHash: "8d0e0c5e49ab6669",
    claimHash: "cc51cd690cebc0be",
  },
  {
    rule: "A",
    file: "apps/seller-service/src/controllers/seller/shop.ts",
    fn: "deleteShop",
    stmt:
      "prisma.products.updateMany({ where: withProductNotDeleted({ shopId: seller.shop.id, }), data: { isDeleted: true, deletedAt }, })",
    reason:
      "The hide is idempotent: zero matches means the shop's products were already hidden, and hiding them again changes nothing. The restore path in the same file was a defect and is fixed, not listed here.",
    fnHash: "125d0507c3ace6dd",
    claimHash: "3c3c676128891343",
  },
  {
    rule: "A",
    file: "apps/seller-service/src/jobs/shop-deletion.job.ts",
    fn: "runShopDeletion",
    stmt:
      "tx.products.updateMany({ where: withProductNotDeleted({ shopId: shop.id, }), data: { isDeleted: true, deletedAt: now }, })",
    reason:
      "The hide is idempotent and the job is meant to be re-runnable: zero matches means this shop has no live products left to hide, and the deletion continues either way. Re-read on 2026-12-20, when this cut typed the transaction callback in this function: the guarded statement is unchanged - same where, same data, same predicate - so zero still means exactly what this reason says it means; what moved is the type of the handle the write is made on, from `any` to `Prisma.TransactionClient`, which is the cut's point.",
    fnHash: "c90c1c0c99d6c524",
    claimHash: "c38f1ab62fda0c9a",
  },
  {
    rule: "A",
    file: "apps/seller-service/src/controllers/seller/analytics.ts",
    fn: "trackShopVisitor",
    stmt:
      "prisma.shopAnalytics.updateMany({ where: { shopId }, data: { totalVisitors: { increment: 1 } }, })",
    reason:
      "The P2002 recovery arm: two visits raced to open this shop's analytics row, the create just above lost the race, and the row that won already carries this visit, so the loser's increment is the one that lands. Zero matches means the row was deleted again in the moment between the lost create and this write; the next visit re-creates it, so nothing is silently wrong and one visit goes uncounted. The count is discarded rather than logged - if it were logged, a zero here would be a signal that analytics rows are being deleted under live traffic, which is worth seeing. Known trade: in a narrow window this can over-count by one, because when the winning create seeded the row from the visitor rows it already had, that seed included this visit's row and this increment counts the same visit twice.",
    fnHash: "65b53fc0a433a453",
    claimHash: "6be5b184145e1861",
  },
  {
    rule: "A",
    file: "apps/order-service/src/controllers/order/cases.ts",
    fn: "clearUnattributedRefund",
    stmt:
      "tx.orders.updateMany({ where: statusPromotion.where, data: { refundStatus: statusPromotion.data.refundStatus, refundOwedMinor: promotion.refundOwedMinor ?? null, refundSettledBaseMinor: promotion.refundSettledBaseMinor ?? null, refundNote: promotion.refundNote ?? null, updatedAt: now, }, })",
    reason:
      "Promotes the row to refunded when a clear brings its committed figure to the order's total. Zero rows means the row's status became one of the five a case, a dispute or the refund path owns, so the promotion is not this route's to make and is left to whoever owns the row now. The clear is not abandoned: the case event, the mark clear and the settled marker in the same transaction are written either way, which is why the count is dropped rather than asserted - a throw here would roll back money facts that are right because a status this route may not touch had moved, and turn another route's state into a failed clear. What a miss leaves behind is a row another route is already watching, so nobody has to be told. This write is one of the two that set refundStatus directly and it may do so: it writes refundStatus and the reservation fields and never orders.status, which is the column the event writer owns, and the fold reads moneyState from order_events and never reads refundStatus, so it adds no money fact a log row would have to explain - though the other side of that is real, and a surface reading the fold will not see this promotion until the column has an event of its own. The hash moved on 2026-12-13, and this entry was re-read on that move: the settled-marker spread in this function now sends `settledMarkerFor(...).data` rather than the builder's own return, because the stamp inside it is now decided by whether the figure moved. That is a different updateMany a few lines above this one and it changes which columns the marker write carries - never this statement, its where or its data. Zero still means the row's status became one of the states a case, a dispute or the refund path owns. This branch's own move, re-cut onto d22ba6fa on 2026-12-13, was re-read on that move. The clear's own update in this function now carries a figure a person gave it, when the request body names one, in the same write that clears refundUnattributedAt; a clear that attributes nothing says so in the case event's note rather than printing a zero as a figure; and the clear's where is pinned to the committed total the figure was priced from, so a decision landing between the route's read and the commit refuses the clear. This guarded statement is the promotion below that one, its where and its data are untouched, and zero here still means the row's status became one another route owns. The hash was regenerated against this merged tree, not carried across. Re-keyed again on 2026-12-13 when the where and the status value moved into refundStatusPromotion: the field is still named in this statement rather than spread from the descriptor, because a spread status is an unprovable pair here and a non-write to the one-writer census, and the guards are worth more than the four characters of spelling they cost. Re-read again on 2026-12-13, when the clear gained a zero-total conjunct above this statement: the promotion now runs only where the order's total is above zero, so a zero total skips this write entirely rather than running it and matching nothing, and zero rows here still means only what it meant above - the row's status became one another route owns. Nothing reaches the new conjunct today, because recordRefundedMinor refuses a zero-total row at the cap before this line and the block runs only for a non-zero amount; it is there so a loosened cap cannot promote an unknown price to a finished refund. The hash moved again on 2026-12-14, and this entry was re-read on that move: the clear now clears the PAYMENT's own drift row (payment_drifts) in the same transaction as the order's mark and this promotion, and reads that update's count so a miss rolls the transaction back instead of leaving a payment drifted with the order's mark gone. The guarded statement here is the promotion, and it is untouched: the where is still statusPromotion.where, the data still names the same four fields, and zero rows still means the row's status became one of the five a case, a dispute or the refund path owns. What changed is which rows the route clears around it, not what a zero on this write means. The hash moved again for row 1985's log cut, and this entry was re-read on that move: the function now appends the refund_settled event to the order's own log inside this transaction, and hands that append a claim naming the committed figure and the settled marker it just raised. That is a write of its own, counted and allow-listed separately; every guarded statement listed above is untouched, and zero on each still means exactly what it meant. The hash moved again on 2026-12-16 and this entry was re-read on that move: the clear now records the money it counted as a movement entry with a null refund id, because this path holds no provider refund id, and it records the drift episode it counted on its own list so the failure arm never tries to match a derived string. Neither reaches this write: the promotion's where and data are the ones this entry has always named, the count is still dropped for the reason above, and the refundStatus and reservation fields it sets are untouched. The hash moved again on 2026-12-16 and this entry was re-read on that move: the movement the clear records now also carries the payment it was counted against, so a failure is checked against payment and amount rather than the amount alone. That is the movement push in the marker write, not this promotion write, whose where, data and dropped count are unchanged. The hash moved again on 2026-12-16 and this entry was re-read: the clear's drift-episode guard now reads the union of the new `refundAttributedDriftKeys` list and the `refundSettledIds` list it replaced, because a row attributed before the column existed holds its episode only in the old one, while the write still pushes to the new list alone. That is the read and the guard above this promotion write, not this write, whose where, data and dropped count are unchanged. The hash moved on 2026-12-17 and this entry was re-read on that move: the clear's own write in this function gained refundOwedSource beside the figure it promotes, which is a sibling write and not this one. The statement above is unchanged - same where, same data, and zero still means what the reason says it means - so only the function's other writes moved. The hash moved on 2026-12-20, and this entry was re-read on that move: the clear now reads `refundIds` off the payment's drift row inside the same transaction and records the provider's own name for the refund on the movement it pushes, when that row names exactly one refund this order does not already account for. That is a read above this promotion and the marker write's movement push, not this statement: the where is still the promotion's own, the data still names the same fields, and zero rows here still means the row's status became one of the five a case, a dispute or the refund path owns. The hash moved on 2026-12-20 again, and this entry was re-read on that move: the order event this function appends now carries `refundKey: attributedRefundId` instead of a null, so the log and the settled movement name the same refund. That is the appended event's own data, not this promotion statement, whose where, data and dropped count are unchanged. Re-read on 2026-12-20, when this branch typed the transaction callback in this function (row 3317): the guarded statement is unchanged - same where, same data, same predicate - so zero still means exactly what this reason says it means; what moved is the type of the handle the write is made on, from `any` to `Prisma.TransactionClient`, which is the cut's point. Re-read on 2026-12-20, when this cut typed the transaction handle this helper takes: the guarded statement is unchanged - same where, same data, same predicate - so zero still means exactly what this reason says it means; what moved is the type of the handle the write is made on, from `any` to `Prisma.TransactionClient`, which is the cut's point, and the write is now checked against that type instead of against nothing. Re-read on 2026-12-21, when the four unpriceable-total guards landed: this function gained a guard above the cap comparison - an unpriceable total is refused with a 409 before `owedMinor > NaN` is asked, because every comparison against NaN is false and the cap passed every figure through. The guarded write this entry names is untouched: same where, same data, same count, and a zero still means the row moved off the status the clear pinned. Re-read on 2026-12-23, when the drift identity began riding the settled movement and the release began dropping it: the guarded statement is unchanged and neither its count nor its where moved, but the function body did, so this entry was re-read and its hash regenerated. Re-read on 2026-12-24, when the clear gained an event of its own: this function now calls recordOrderEventOnly inside the same transaction, appending a `refund_attributed` row whose discriminator names the order and the instant, so the log can say a mark came off and not only that one went on. That is a new write beside the clear, not this statement: the guarded write is still the promotion, its where is still statusPromotion.where, its data still names refundStatus, refundOwedMinor, refundSettledBaseMinor, refundNote and updatedAt, and zero rows here still means the row's status became one of the five a case, a dispute or the refund path owns. Nothing about the new event reaches what a zero on this write means - it is appended for a row the clear did find, in the same transaction, and a promotion that matches nothing does not change that the append runs. Re-read on 2026-12-24, when the marker write above this one gained `refundStatus` in its compare-and-set: the promotion's where, data and dropped count are unchanged. Re-read on 2026-12-25, when the log-append claim's count began telling a dedupe hit from a claim miss: the guarded statement is the promotion, and neither its where, its data nor its dropped count moved - what changed is the arm above it that reads the append's own count, which now answers a different 409 sentence for a repeat of a clear that already recorded the money. Zero rows here still means the row's status became one of the five a case, a dispute or the refund path owns. Re-read on 2026-12-26, when the clear began committing the person's cap to the order's log: the guarded statement is still the promotion, its where, its data and its dropped count are unchanged, and the new `refund_committed` append is a second log row written beside the `refund_attributed` one a few lines below. A promotion that matches nothing does not change that either append runs, so zero rows here still means the row's status became one another route owns. The hash moved on 2026-12-27, and this entry was re-read on that move: the clear now ends the stale copies of the payment's stamp on its other orders - a second orders.updateMany in this function, keyed on the payment and matched to the writer's own live-order filter - and reports its count instead of asserting it. That is a new write beside the promotion, not this statement: the where is still statusPromotion.where, the data still names the same fields, and zero rows here still means the row's status became one another route owns.",
    fnHash: "e34c9ffcbd5499b3",
    claimHash: "2209439bfa5cc9ef",
  },
  // RETIRED 2026-12-23, row 3839: the refundedMinor fill in settleManualOrderRefund used to drop
  // its count, and this entry was the allowance for that. The cut now reads it - `const filled =
  // await tx.orders.updateMany(...)` and `if (filled.count === 1)` - because the count decides
  // whether the commitment the same transaction appends to the order's log is true. So the write
  // satisfies the rule it was excused from, and the entry is retired rather than lost: the same
  // statement is still guarded on the row's absent refundedMinor, and a zero still means another
  // path recorded the amount first.
  {
    rule: "A",
    file: "apps/order-service/src/controllers/order/shared.ts",
    fn: "completeOrders",
    stmt:
      "tx.orders.updateMany({ where: { id: { in: done.map((order: any) => order.id) } }, data: { notifyPendingAt: new Date() }, })",
    reason:
      "The stamp lands on orders this run claimed in the same transaction, so a mismatch means the transaction is broken, not that a caller was wrong. Zero is the claim failing, and the claim itself already reports that. The hash moved on 2026-12-09 when this function grew the redemption-duplicate arm, and this entry was re-read on that move: the guarded statement and its where are unchanged, and the new arm does not give a zero a second meaning. A duplicate redemption throws P2002 from inside the same `$transaction`, which rolls the whole thing back and retries the claim, so this write never commits over part of `done` - it either stamps every id this run claimed or the transaction is gone and its answer was never read. Zero still means the claim did not land, and the claim reports that. The hash moved again on 2026-12-10, when the coupon block inside this function stopped asking whether a missing counter was absent with the `count` command and started repairing the row instead: the absence question became an aggregate a transaction permits, the first use is written by the raw document write, and a repair that loses the row to another writer falls back to the guarded increment. None of that is this write - the where and the data are unchanged, and zero still means the claim did not land - but the function hash covers the whole body. The hash moved a third time on 2026-12-10, when the coupon block stopped leaving an unanswerable absence check behind as a discount nobody counted: a lost compare-and-set now recovers the use (the absent-counter repair, then a guard on a fresh read, then an unguarded increment) and refuses only at the code's own cap. None of that is this write - the where and the data are unchanged, and zero still means the claim did not land. The hash moved a fourth time on 2026-12-10, and this entry was re-read on that move: the status write in this function above the stamp now goes through recordOrderEvent (apps/order-service/src/utils/order-events.ts), which sets stateVersion and lastEventAt beside the status it writes and appends the matching row to order_events, and the completion event is chosen by the status the update lands on. That is not this write: its where is still the ids this run claimed, its data is still the notifyPendingAt stamp, and zero still means the claim did not land. The hash moved a fifth time on 2026-12-11, when the completion started resolving a retired code's use through the claim the checkout wrote: where an order's stored coupon text answers to no row, the coupon id now comes from the claim keyed by the order's session, and that path takes the use without the cap or per-user refusal because a retired row's ceiling gates nothing. That is not this write - its where is still the ids this run claimed, its data is still the notifyPendingAt stamp, and zero still means the claim did not land. The hash moved a sixth time on 2026-12-12, and this entry was re-read on that move: the buyer's placed notice above the stamp now names the order by its short number (orderNumberOf(orders[0]), packages/utils/order-number.ts) instead of always printing the 24-character id, and keeps the old hex sentence only as the fallback for a row that carries no number - a row written before the column existed, or one a fixture inserted. That is not this write: its where is still the ids this run claimed, its data is still the notifyPendingAt stamp, and zero still means the claim did not land. The hash moved a seventh time on 2026-12-13, and this entry was re-read on that move: this function's local `isWriteConflict` copy is gone and the retry above this write now imports the shared predicate from packages/utils/write-conflict, so the arm it retries on is the union of the arms the twelve former rule sets carried - code 112 in both spellings, codeName WriteConflict, an errorLabels TransientTransactionError entry, a deadlock message, meta.code and ReservationRaceError - instead of the P2034-or-message pair this file carried. The consequence, which is not about this write: the retry around it now treats shapes as conflicts it did not before - a 112, a codeName, a bare label, a deadlock message, a meta.code or a reservation race - so a lost race on those shapes is retried once where it used to surface, while this guarded statement's where, data and meaning are unchanged.  Re-read on 2026-12-21, when the dead `paymentMethodLabel` parameter was deleted from this function: no guarded statement moved - the where is still the ids this run claimed, the data is still the notifyPendingAt stamp, and zero still means the claim did not land. What moved is the signature: the parameter was never read, and the two callers that passed `order.paymentMethod ?? 'Credit Card'` for it were handing a confident default to a decision nobody made. Re-read on 2026-12-23, when the local `isRedemptionDuplicate` const became the shared predicate in packages/utils/error-classification.ts (rows 2489 and 2495): the arms are the same two - P2002 on coupon_redemptions, or E11000 with dedupeKey in the message - and the shared form also answers a numeric code, which P2002 never is. The guarded statement, its where and its data are untouched, and zero still means the claim did not land.",
    fnHash: "3a5f1231b8cf7d9f",
    claimHash: "ec647080f2cb8798",
  },
  {
    rule: "A",
    file: "apps/product-service/src/utils/discount-code-claim.ts",
    fn: "releaseDiscountCodeClaim",
    stmt:
      "prisma.discountCodeClaims.deleteMany({ where: { sellerId, lockedAt } })",
    reason:
      "The sellerId and lockedAt match is the ownership check, so zero is the answer it is asking for: this request no longer owns the claim and there is nothing of its own to release. The function returns void and its caller releases in a finally, so that answer is never read - deliberately, because the claim goes stale on its own and a release that throws is logged rather than turned into a failed create for a code that is already written.",
    fnHash: "34036eff862dec74",
    claimHash: "6ed5421aec031265",
  },
  {
    rule: "A",
    file: "apps/order-service/src/utils/order-cancel.ts",
    fn: "cancelOrderClaim",
    stmt:
      "tx.products.updateMany({ where: { id: item.productId }, data: { stock: { increment: item.quantity } }, })",
    reason:
      "The fallback restock after the guarded one missed, on the cancel path. Re-read on 2027-01-01 for row 4,439: the order update above this fallback now writes the refund status through the shared close write, so a row whose `refundedMinor` records money that went back keeps it priced and gains the provider marker beside it. This statement is untouched - same where, same data, same increment - so zero here still means only that the product row is gone. The where is the id alone, so zero means the product row is gone, and a product that does not exist has no stock to put back - the code's own comment says restocking it is a no-op. It cannot miss on a row that exists. The hash moved on 2026-12-13, and this entry was re-read on that move: the order update above this fallback stopped writing `deliveryStatus: \"Cancelled\"`, because a cancellation now records its ending as the fold's own fact and the column keeps the step the parcel reached. That is the order write, not this one - the where here is still the product id alone, the data is still the increment, and zero still means only that the product row is gone. The hash moved on 2026-12-09 and this entry was re-read on that move. Row 583 made the claim's own guard an argument (extraGuard, ANDed with the shared arms) instead of a replacement for them, and moved the shared arms into cancelSafetyArms(order), which this function and the payment_intent.canceled door both call. None of that reaches this write: the where is still the product id alone, the data is still the increment, and zero here still means only that the product row is gone. The change is to the claim's order update above this fallback, which is why the function's hash moved and this statement did not. The hash moved again on 2026-12-10, and this entry was re-read on that move: the order-status write in this function above the fallback now goes through recordOrderEvent (apps/order-service/src/utils/order-events.ts), which bumps stateVersion and stamps lastEventAt in the same statement and appends the matching row to order_events, and the claim takes the actor that event records. That is the order write, not this one: the where here is still the product id alone, the data is still the increment, and zero still means only that the product row is gone. The hash moved again on 2026-12-10, and this entry was re-read on that move: the transition keys in this function now name the order's position (positionedDiscriminator, order-events.ts), because a key built from the status alone made a second cancellation from the same status read as a retry of the first and dropped the fact. That is the order write above this fallback, not this one: the where here is still the product id alone, the data is still the increment, and zero still means only that the product row is gone. The hash moved again on 2026-12-10, and this entry was re-read on that move: the claim's order update now also pins the two figures the queued cap and its base are priced from, refundedMinor and refundSettledMinor, through cancelRefundPriceArms(order) in the same AND as the shared arms and the caller's guard, so a figure that moves between the read and the write refuses the claim instead of pricing a cap from a row that has moved past it. That is the order write, not this one: the where here is still the product id alone, the data is still the increment, and zero here still means only that the product row is gone. The hash moved again on 2026-12-10, and this entry was re-read on that move: the coupon give-back above this fallback changed from one decrement by the code text to one decrement per released row, taken off the coupon row that row names by id, and the claim now carries each released row's id and dedupe key so the undo can restore them. That is the coupon write above this fallback, not this one: the where here is still the product id alone, the data is still the increment, and zero here still means only that the product row is gone. The hash moved again on 2026-12-12, and this entry was re-read on that move: the coupon give-back above this fallback no longer skips when the order row records no code text, so the release runs on the redemption rows alone and the counter comes off the code row each row names. That is the coupon write above this fallback, not this one: the where here is still the product id alone, the data is still the increment, and zero here still means only that the product row is gone. The hash moved again on 2026-12-12, and this entry was re-read on that move: the claim now asks, before it writes anything, whether a decided case on this order still stands against the money moving (utils/order-cancel-decision.ts), and returns false rather than reaching the restock when one does. That is a read above this write and it changes nothing about it: the where is still the product id alone, the data is still the increment, and zero here still means only that the product row is gone. The hash moved again on 2026-12-13, and this entry was re-read on that move: the refund note this function writes on a paid cancellation used to say the refund is with the payment provider and has not settled yet, and the admin refunds queue printed that directly under its own sentence saying the provider state cannot be read from the order - two sentences contradicting each other on the screen where a person settles money, and on rows whose refund attempt answered no-provider the confident sentence was simply false. The two card arms now say who ended the order and that a person is owed the money, and leave the provider state unsaid; the cash arm is unchanged. That is a string in the data written by the order update above this fallback, not this write: the where here is still the product id alone, the data is still the increment, and zero here still means only that the product row is gone. The hash moved again on 2026-12-16 and this entry was re-read on that move: the order write above this fallback now takes the cap and the base it queues from refundCapThisCancelQueues, one definition that the not-issued undo pins its release arms against, so the claim and the release cannot state different figures. That is a call above this fallback and the data of the order update above it, not this write: the where here is still the product id alone, the data is still the increment, and zero here still means only that the product row is gone. The hash moved again on 2026-12-17, and this entry was re-read on that move: the claim now takes its cap and its base from refundCapThisCancelQueues, which writes them only when the order's total prices - a total whose hundredfold overflows leaves no cap on the row, and a person prices it from the payment record instead. That is the data of the order update above this fallback, not this write: the where here is still the product id alone, the data is still the increment, and zero here still means only that the product row is gone. The hash moved on 2026-12-17 and this entry was re-read on that move: the order write in this function gained refundOwedSource beside the refund figure it sets, which is a sibling write and not this one. The statement above is unchanged - same where, same data, and zero still means what the reason says it means - so only the function's other writes moved. The hash moved on 2026-12-19, and this entry was re-read on that move: the transition key on the order write above this fallback no longer takes its position from the caller's read - that write passes `position: \"rowVersion\"` and the writer appends the row's own `stateVersion`, so the key names the version the row holds inside the transaction rather than the one the caller had read. That is the order write above this fallback, not this one: the where here is still the product id alone, the data is still the increment, and zero here still means only that the product row is gone. Re-read on 2026-12-20, when this cut typed the transaction handle this helper takes: the guarded statement is unchanged - same where, same data, same predicate - so zero still means exactly what this reason says it means; what moved is the type of the handle the write is made on, from `any` to `Prisma.TransactionClient`, which is the cut's point, and the write is now checked against that type instead of against nothing.",
    fnHash: "8c95fe53c5384cd8",
    claimHash: "b7558bb656887836",
  },
  {
    rule: "A",
    file: "apps/order-service/src/controllers/order/orders.ts",
    fn: "claimAndRestock#1",
    stmt:
      "tx.products.updateMany({ where: { id: item.productId }, data: { stock: { increment: item.quantity } }, })",
    reason:
      "The fallback restock after the guarded one missed. The where is the id alone, so zero means the product row is gone, and a product that does not exist has no stock to put back - the code's own comment says restocking it is a no-op. It cannot miss on a row that exists. The hash moved on 2026-12-13, and this entry was re-read on that move: the order update above this fallback stopped writing `deliveryStatus: \"Cancelled\"`, because a cancellation now records its ending as the fold's own fact and the column keeps the step the parcel reached. That is the order write, not this one - the where here is still the product id alone, the data is still the increment, and zero still means only that the product row is gone. The hash moved on 2026-12-10 and this entry was re-read on that move. Row 1470 put the case-hold arm (noCaseHoldsTheMoney) into the claim's where above this fallback, on the one resolution that refunds: the order update now refuses a row a case opened on between the route's read and this claim, instead of cancelling and refunding an order whose money the case owns. That is a change to the order write, not to this one: the where here is still the product id alone, the data is still the increment, and zero still means only that the product row is gone. The hash moved again on 2026-12-10, and this entry was re-read on that move: the order-status write in this claim above the fallback now goes through recordOrderEvent (apps/order-service/src/utils/order-events.ts), which bumps stateVersion and stamps lastEventAt in the same statement and appends the matching row to order_events. That is the order write, not this one: the where here is still the product id alone, the data is still the increment, and zero still means only that the product row is gone. The hash moved again on 2026-12-10, and this entry was re-read on that move: the transition keys in this function now name the order's position (positionedDiscriminator, order-events.ts), because a key built from the status alone made a second cancellation from the same status read as a retry of the first and dropped the fact. That is the order write above this fallback, not this one: the where here is still the product id alone, the data is still the increment, and zero still means only that the product row is gone. The hash moved again on 2026-12-10, and this entry was re-read on that move: the coupon give-back above this fallback changed from one decrement by the code text to one decrement per released row, taken off the coupon row that row names by id, and the claim now carries each released row's id and dedupe key so the undo can restore them. That is the coupon write above this fallback, not this one: the where here is still the product id alone, the data is still the increment, and zero here still means only that the product row is gone. The hash moved again on 2026-12-12, and this entry was re-read on that move: the dispute claim now asks the same standing-decision question inside its own transaction before the order event, and returns false for the cancel-refund resolution when a decided case still stands. That is a read above this write and it changes nothing about it: the where is still the product id alone, the data is still the increment, and zero here still means only that the product row is gone. The hash moved again on 2026-12-12, and this entry was re-read on that move: the refunding arm of this claim now carries two more arms on the order write above this fallback - the recorded-loss shape (chargebackLossAbsentWhere), so a Paid row whose bank loss is already recorded cannot be refunded here a second time, and the two figures the queued cap is priced from (cancelRefundPriceArms), pinned to what the route read. Both are clauses of the order write above, not of this one: the where here is still the product id alone, the data is still the increment, and zero here still means only that the product row is gone. The hash moved on 2026-12-17 and this entry was re-read on that move: the order write in this function gained refundOwedSource beside the refund figure it sets, which is a sibling write and not this one. The statement above is unchanged - same where, same data, and zero still means what the reason says it means - so only the function's other writes moved. The hash moved on 2026-12-19, and this entry was re-read on that move: the transition key on the order write above this fallback no longer takes its position from the caller's read - that write passes `position: \"rowVersion\"` and the writer appends the row's own `stateVersion`, so the key names the version the row holds inside the transaction rather than the one the caller had read. That is the order write above this fallback, not this one: the where here is still the product id alone, the data is still the increment, and zero here still means only that the product row is gone. The hash moved on 2026-12-20 and this entry was re-read on that move: nothing in this function changed. The move is the file around it - `resolveDeliveryDispute` and `disputeDelivery` now ask the package's cash predicate (`isCashOnDeliveryOrder`) where they compared `paymentMethod` to the string \"Cash on Delivery\", so a row stored as COD is priced as a manual refund and accepted by the delivery-problem gate. That is a sibling function and a string in another write: the where here is still the product id alone, the data is still the increment, and zero here still means only that the product row is gone. The hash moved on 2026-12-21 and this entry was re-read on that move: the refund cap the delivery-dispute resolution queues is no longer written when the order's total cannot be priced - `Math.max(0, NaN)` is NaN, and NaN in that column reads as nothing owed - so the write omits the cap and its source and the note says a person prices it. The hash moved on 2026-12-29 and this entry was re-read on that move: the sibling `resolveDeliveryDispute` now writes the refund fields on a delivered cash order at Pending as well as on a Paid one, because that route is only reachable with an open delivery dispute and `disputeDelivery` refuses unless the parcel is Delivered, the order is cash on delivery and the status is Pending - so Pending there means the shop marked the parcel delivered and the buyer never confirmed, and the row it used to skip was a buyer told a hand refund was owed with nothing recording it. Whether the courier's cash reached the platform is the order's own `cashRemittedAt`, written by `recordCashRemittance` - neither the gate nor the condition that decides this write reads it, so Pending here does not say the cash was collected either way. That is the condition and the data of the order update in the sibling function, not this write: the where here is still the product id alone, the data is still the increment, and zero here still means only that the product row is gone. The hash moved on 2026-12-30 and this entry was re-read on that move: the delivery-dispute claim inside `resolveDeliveryDispute` now builds its `unset` conditions from the package's `DELIVERY_DISPUTE_UNSET_COLUMNS` list instead of naming `refundStatus` in a literal, so the claim that opens a dispute and the resolution's claim that closes it read one list. That is the order write above this fallback, not this one: the where here is still the product id alone, the data is still the increment, and zero here still means only that the product row is gone.",
    fnHash: "41a3023748cadf13",
    claimHash: "fc03043b56e7f42d",
  },
  {
    rule: "A",
    file: "apps/order-service/src/utils/chargeback-order-writes.ts",
    fn: "applyClosedDisputeWrites",
    stmt:"tx.orders.updateMany({ where: won ? chargebackWinClearWhere(intentId, dispute.id) : chargebackLossStampWhere(intentId, dispute.id), data: { ...(won ? chargebackWinClearData() : { needsReconciliationAt: now, reconciliationReason: DISPUTE_RECONCILIATION_REASON, reconciliationKind: \"dispute\", chargebackDisputeId: dispute.id, }), updatedAt: now, }, })",
    reason:
      "Both arms say what a dispute does to the orders of one payment, and repeating the same event changes nothing: the lost arm (chargebackLossStampWhere) stamps an order that carries no stamp and either no recorded loss or a loss belonging to another dispute (the loss record carries the dispute id the arm matches on, a soft-deleted order is left alone because the queue read filters it out so a stamp on one is never seen, and a row stamped before the id existed is treated as already recorded), and it clears chargebackLostAt and chargebackLostMinor as it stamps, the way a win does: the second arm matches exactly the row that carries another dispute's loss, and that figure is what the hand-payout guard reads, so leaving it would keep an earlier loss in front of the guard while the marker named this dispute. The won arm (chargebackWinClearData) clears only the stamps this handler itself wrote, matched by the dispute kind it now writes (row 1189) with its own sentence as the fallback on rows stamped before the kind existed, together with the loss that close recorded and the id it carried. Since row 1434 its where is chargebackWinClearWhere, which is the dispute stamp AND a row that either carries no dispute id or carries this one, so a win on one dispute clears that dispute's stamp and that dispute's own refund state and nothing on a row whose money the bank kept on another dispute; a row stamped before the id existed carries no id, so it is still the win's to clear, and a row carrying a different dispute's id keeps its stamp, its loss and its refund state exactly as they were. That is a narrower match than the reason-only where it replaces, not a wider one. Zero on the lost arm therefore means every order of the payment is already stamped, already closed as a loss, or is not one the queue can show; zero on the won arm means none is left to clear. The count is not the handler's signal either way - the notice it sends is counted from the orders it read and from the write below, which reads its own count for the orders it blocked. The hash moved on 2026-12-09 and this entry was re-read on that move. Row 583 added a call to refuseRefundOverMoneyOnRecord ahead of the processRefund call in the replaced-session arm and in the seller-unavailable arm of the succeeded-payment branch, each reading refundStatus and the refund amounts on the orders the branch had already loaded, and each returning before the provider is asked. Neither is near this write and neither reaches it. The guarded statement itself did not change: the where is still disputeStampWhere or chargebackLossStampWhere, the data is still the same two arms, and zero still means what it meant above. The hash moved again later on 2026-12-09, inside the same function: the any-order branch no longer reads one arbitrary order on the session, it reads them all, and its debt gate names whether the order was ever completed instead of comparing payment intents. That branch runs only when no completable order exists, and it returns before this write's arm is reached in every case it handles. This guarded statement, its where and its data are untouched by that change. The hash moved a third time on 2026-12-09 and this entry was re-read on that move. Row 583 (the shared cancel arms) changed the payment_intent.canceled door that lives inside this function: the claim guard that door built for itself is now cancelSafetyArms(order), the same function the default guard uses, so a caller's own arm is ANDed with the shared ones instead of replacing them, and the read that feeds it selects the columns those arms test. That door runs on a cancelled intent, not on a dispute event, so it does not reach this write. The guarded statement itself did not change: the where is still disputeStampWhere or chargebackLossStampWhere and the data is still the same two arms, so zero still means what it meant above. The hash moved again on 2026-12-09 for row 1455: the arm's event condition now admits `charge.dispute.funds_reinstated` and `won` is true for it, so a reinstatement reaches this write down the won arm - the same clear of the stamp, the loss record and the dispute id, matched by the won arm's own where - which since row 1434 is chargebackWinClearWhere, not the disputeStampWhere this sentence named when row 1455 moved the hash. The guarded statement, its where and its data are untouched; what moved is which events reach them. The hash moved again on 2026-12-10, when this branch was rebased onto master 7da7ab4a, and it moved because the guarded statement changed: master's won arm is disputeStampWhere(intentId) and this branch's is chargebackWinClearWhere(intentId, dispute.id), which is the row-1434 scoping described above. The figure here is the scanner's own for the merged body, taken over the body with comments stripped - a comment cannot move it - and the hash is keyed to that body: master's guarded statement is byte-identical to the merged one here, so what moved the figure is the function body around it, and a body that changes again without this entry being re-read makes --strict fail with a stale entry for orders.ts in createOrder. A dead entry is a different failure: that is the allow-list naming a write that no longer exists. The hash moved again on 2026-12-10 and this entry was re-read on that move. A refusal guard was added inside this function, ahead of this write: the closed arm of the dispute handler now reads the dispute rows of the payment and returns before reaching this write when the incoming status contradicts the state already recorded, so a contradicting closed event writes no order or dispute state. The guarded statement itself did not change - the where is still chargebackWinClearWhere or chargebackLossStampWhere and the data is still the same two arms - so zero still means exactly what it meant above. The refusal does write now, just not here: it puts the event on the reconciliation queue with recordReconciliation before returning, which is a record a person reads rather than a silent no-op. The call is in orders.ts, which is why the number moved; this text is in the script, which is why correcting it costs nothing. The hash moved again on 2026-12-10, and this entry was re-read on that move: the refund-allocation write in the partial-refund branch below now runs for an allocation that adds no figure to the order's committed total, writing the settled marker alone with no refundedMinor in its data, because a provider refund can land on a row a case decision already reserved. Neither reaches this write. The where is still won ? chargebackWinClearWhere(intentId, dispute.id) : chargebackLossStampWhere(intentId, dispute.id), the data is still the same two arms, and zero still means every order of the payment is already stamped, already closed as a loss, or is not one the queue can show. The hash moved again on 2026-12-10 for row 1455's notice: the sync loop above this write now keeps the orders it synced and whose seller they belong to, and the notice below is built from the wallet read back after that sync instead of from the fact that a sync was called. The guarded statement, its where and its data are untouched by that, so zero still means what it meant above: every order of the payment is already stamped, already closed as a loss, or is not one the queue can show. The hash moved again on 2026-12-10 for row 1523 and this entry was re-read on that move. A conditional write was added inside this function, ahead of this write: the closed arm's claim on the dispute row, whose where carries the states its read saw, so a close whose row moved in between matches nothing and returns before reaching this write with no order or dispute state written. The guarded statement itself did not change - the where is still chargebackWinClearWhere or chargebackLossStampWhere and the data is still the same two arms - so zero still means exactly what it meant above. The claim does write now, just not here: it updates the dispute row it matched, or creates the row the read found absent, and that write is what decides whether the order writes below run at all, which is why the number moved. The figure here is the scanner's own for the merged body, taken over the body with comments stripped, so it covers row 1455's notice, the refund-allocation write and this one together: restoring any of the three in the merged tree makes --strict fail with a dead entry for orders.ts in createOrder, and that is what the hash is keyed to. The hash moved again on 2026-12-10, and this entry was re-read on that move: the settled-total reduce in the refund-allocation branch now declares its accumulator as a number, so the sum the hold reads is not nullable. That is a type annotation and a comment on one statement two hundred lines above this write, which is untouched: the where is still won ? chargebackWinClearWhere(intentId, dispute.id) : chargebackLossStampWhere(intentId, dispute.id), the data is still the same two arms, and zero still means every order of the payment is already stamped, already closed as a loss, or is not one the queue can show. The hash moved again on 2026-12-10, and this entry was re-read on that move: the partial-refund branch's plan input now carries each order's settled marker, and the hold that decides whether a payment is marked unattributed asks the markers as well as the committed figure, so an unplaced pool the orders hold only as a reservation is held instead of read as a replay. Neither reaches this write. The hash moved again on 2026-12-10, and this entry was re-read on that move: settledMinorOf now states the settled-marker rule once for the hold and for the writer, and the partial-refund branch's settled total is summed from the orders it refunded rather than from the map it built beside them. Neither reaches this write: the where is still won ? chargebackWinClearWhere(intentId, dispute.id) : chargebackLossStampWhere(intentId, dispute.id), the data is still the same two arms, and zero still means every order of the payment is already stamped, already closed as a loss, or is not one the queue can show. The where is still won ? chargebackWinClearWhere(intentId, dispute.id) : chargebackLossStampWhere(intentId, dispute.id), the data is still the same two arms, and zero still means every order of the payment is already stamped, already closed as a loss, or is not one the queue can show. Re-read on 2026-12-31 for row 4394: the refund release arm's terminal guard now appends a `refund_record_refused` event (reason `settled_marker_unexplained`) on the order the payment carries, when that order's settled figure exceeds what its own entries explain. That is an event append through `recordOrderEventOnly` inside its own transaction, not a guarded updateMany, and this entry's write, its where, its data and its zero meaning are untouched. That sentence covers two of the three changes: asPlanInput prices each order's settled marker through settledMinorOf instead of the raw column, and the hold's condition is no longer an equality - it asks whether the record covers the charge's money and whether that much settled, which is the change that stops a payment being held for having recorded too much. The hash moved again on 2026-12-10: settledInFull no longer asks whether any refund is in flight, it asks whether the refunds that moved cover the charge's own refunded figure, so a failed refund no longer opens the promotion gate; and a failed refund now gets its own sentence in the order note and the admin detail, and loses the confirm-it-at-the-provider tail, because a refund that did not go through has nothing at the provider to confirm: the sweep re-issues a cancelled order's refund under a repair key and hands the payment to a person after a day if that keeps failing, and a refund on an order that was not cancelled has nothing retrying it. Neither reaches this write: the where is still won ? chargebackWinClearWhere(intentId, dispute.id) : chargebackLossStampWhere(intentId, dispute.id), the data is still the same two arms, and zero still means every order of the payment is already stamped, already closed as a loss, or is not one the queue can show. The hash moved again on 2026-12-10, and this entry was re-read on that move: the four order closes this function's webhook doors run - the replaced-session close, the reclaim close, the seller-unavailable close and the intent-canceled close - now go through withOrderEvent (apps/order-service/src/utils/order-events.ts), so each runs in its own transaction with its own order_events row, its stateVersion bump and a discriminator keyed on the provider event. None of them reaches this write: the where is still won ? chargebackWinClearWhere(intentId, dispute.id) : chargebackLossStampWhere(intentId, dispute.id), the data is still the same two arms, and zero still means every order of the payment is already stamped, already closed as a loss, or is not one the queue can show. The hash moved again on 2026-12-10, and this entry was re-read on that move: four refund guards in this function now name `unverified` as well - the chargeback claim's notIn, its settledOrOwed set, and the same notIn on the two other write paths that stamp a refund state. That is the status a committed refund carries when the payment provider could not be read, and a refund that is owed or whose outcome is unknown must not be overwritten: overwriting it loses the row the settle sweep is asking the provider about, and the question is then never answered. The guarded statement, its where and its data are untouched by that: the where is still won ? chargebackWinClearWhere(intentId, dispute.id) : chargebackLossStampWhere(intentId, dispute.id), the data is still the same two arms, and zero still means every order of the payment is already stamped, already closed as a loss, or is not one the queue can show. The hash moved again on 2026-12-10, and this entry was re-read on that move: the reinstatement arm now writes the dispute row's state as well as its amount, because the ledger's credit loop takes only a dispute whose state is won (seller-ledger-write.ts:685), so a row left at lost is a debit nothing ever credits back. The guarded statement, its where and its data are untouched by that: the where is still won ? chargebackWinClearWhere(intentId, dispute.id) : chargebackLossStampWhere(intentId, dispute.id), the data is still the same two arms, and zero still means every order of the payment is already stamped, already closed as a loss, or is not one the queue can show. The hash moved again on 2026-12-10, and this entry was re-read on that move: the caller now states what it is applying as one field, `decision: \"won\" | \"lost\" | \"open\"`, instead of a `won` boolean, so a call cannot say a win and a loss at once, and the open-dispute write's refund-state clause is now one constant shared by both arms instead of a copy inside each. Neither reaches this write: the where is still won ? chargebackWinClearWhere(intentId, dispute.id) : chargebackLossStampWhere(intentId, dispute.id), the data is still the same two arms, and zero still means every order of the payment is already stamped, already closed as a loss, or is not one the queue can show. The same move changed the claim above this write and not this write: each order's own conditional update now takes its lost arm's refund-state clause from the one constant REFUND_STATE_A_DISPUTE_MUST_NOT_OVERWRITE, and the count it returns is read as claimed.count === 1, so an order whose own refund state refuses the claim is not counted as blocked. The where and the data below are the ones this entry has always named - won ? chargebackWinClearWhere(intentId, dispute.id) : chargebackLossStampWhere(intentId, dispute.id), with the same two data arms - and zero still means every order of the payment is already stamped, already closed as a loss, or is not one the queue can show. The hash moved again on 2026-12-10, and this entry was re-read on that move: the function now returns the order ids its claim blocked, as blockedOrderIds, beside the count it already returned, so the reinstatement arm in orders.ts re-opens the refund obligation for exactly the orders this decision cleared rather than for whatever a later read happens to show. The ids are the ones the same claim matched, so the list and the count cannot disagree, and the guarded statement, its where and its data are untouched by that: the where is still won ? chargebackWinClearWhere(intentId, dispute.id) : chargebackLossStampWhere(intentId, dispute.id), the data is still the same two arms, and zero still means every order of the payment is already stamped, already closed as a loss, or is not one the queue can show. The same stamp statement now uses the caller's transaction on the opening path; the predicate and zero-count meaning are unchanged. Re-read on 2026-12-20 for the reader change: the guard reader now follows an arrow whose return type is written down, so `chargebackLossStampWhere` is in this claim for the first time - the where the losing arm stamps with, and the unset of the reconciliation flag it carries. It was invisible to the reader while its return type was inferred, so this hash describes more of the statement than the one it replaces, and the write, its where, its data and its predicate are unchanged. Re-read on 2026-12-31 for row 4394's unread check: the call to recordSettledMarkerUnexplained no longer passes the refund's amount, because the event carries the excess that function computes from the order's own figures - a figure handed in and never read was the defect the check found. The hash moved on that edit and this entry was re-read on the move: this write, its where, its data and its zero meaning are untouched.",
    fnHash: "2e90d82f98a5f500",
    claimHash: "5be273ed9a19e55b",
  },
  {
    rule: "A",
    file: "apps/order-service/src/utils/chargeback-order-writes.ts",
    fn: "applyClosedDisputeWrites",
    stmt:"tx.orders.updateMany({ where: { id: disputed.id, chargebackDisputeId: dispute.id }, data: { chargebackLossIds: { set: [] }, chargebackLostMinor: null, chargebackLostAt: null, chargebackDisputeId: null, }, })",
    reason:
      "The win arm's clear of a legacy loss, and the count is not read at all: it is written only when the row named no dispute ids, and the where is the dispute id the row carries in the scalar column, which is the only identity a row stamped before the ids column existed has. Zero means the row moved off that dispute id between the read and this write - another writer cleared it, or a later dispute stamped it - and in both cases the figure on the row is no longer this dispute's to take off, so writing nothing is the safe direction and the rollup below recomputes from whatever the row names now. Scoping the where to the dispute id is the point: a win on one dispute must not clear a loss another dispute recorded, and this is the shape that would otherwise leave the figure and the dispute id standing on every row that carried a loss at deploy time, with the stamp already off and the hand-payout guard still blocking a payout the bank handed back.",
    fnHash: "2e90d82f98a5f500",
    claimHash: "32a17abaf8140ddf",
  },
  {
    rule: "A",
    file: "apps/order-service/src/controllers/order/orders.ts",
    fn: "undoClaims",
    stmt:
      "prisma.chargeback_disputes.deleteMany({ where: { disputeId, orderId: claim.orderId, state }, })",
    reason:
      "Row 1523. This deletes the dispute row this event created, and only while it still carries this event's own state: the claim that wrote it matched the same three keys, so a row a later decision has already moved no longer matches and is left where that decision put it. Zero means either the claim above never landed, so there is nothing to undo, or another decision took the row after it, and in both cases the row that exists is the one a person should see. It runs only on the path that is about to refuse the whole event, before anything on the order has been written.",
    fnHash: "03994aff2aab4c69",
    claimHash: "65a616e30603c7b2",
  },
  {
    rule: "A",
    file: "apps/order-service/src/controllers/order/orders.ts",
    fn: "undoClaims",
    stmt:
      "prisma.chargeback_disputes.updateMany({ where: { disputeId, orderId: claim.orderId, state }, data: { state: claim.previous.state, decidedAt: claim.previous.decidedAt, providerAmountMinor: claim.previous.providerAmountMinor, ordersWrittenAt: claim.previous.ordersWrittenAt ?? null, }, })",
    reason:
      "Row 1523. This puts a row this event claimed back to the state, decision time and amount it carried when the read that decided took them, and it matches only while the row still says what this event wrote: a row a later decision moved matches nothing, so the undo cannot overwrite a decision that arrived after it. The values restored are the ones read off the same row - the read selects all three for this purpose - not a guess. Like the delete beside it, it runs only on the refusal path, before anything on the order has been written. The statement gained one field on 2026-12-10 and this entry was re-read on that move: the undo now also puts back ordersWrittenAt, the marker that says whether the decision this claim committed was ever applied to the orders - utils/chargeback-writes-sweep.ts acts on a decided row carrying an explicit null, and a repair must never run for a decision that was taken back. The values restored are still the ones the read selected. Where the row carried no marker at all the undo writes null rather than leaving the field alone, because this client reads an absent field and an explicit null alike and cannot put back an absence; that is the safe direction, since the state it restores is the state the read saw, and for a row with no marker that state is not a decided one, so no sweep selects it. Zero still means the claim above never landed or another decision took the row after it, and in both cases the row that exists is the one a person should see.",
    fnHash: "03994aff2aab4c69",
    claimHash: "2a9076506a58dbdc",
  },
  {
    rule: "A",
    file: "apps/order-service/src/utils/payout-default-guard.ts",
    fn: "writePayoutDestination",
    stmt:
      "tx.seller_payout_methods.updateMany({ where: { shopId, isDefault: true }, data: { isDefault: false }, })",
    reason:
      "Clearing the default flag on whichever destination currently holds it, inside the transaction that has already bumped the shop's guard row. Zero matches is the ordinary case - a shop's first destination has no default to clear - and the caller reads the row the create below returns, not this count. The count is not what keeps a shop to one default either: the guard row is, and this clear runs after the winner committed, so the row it clears is the one the winner left. The statement and the hash are the scanner's own, taken from a scan with an empty allow-list and then --write-fn-hashes. Re-read on 2026-12-20, when this branch typed the transaction callback in this function (row 3317): the guarded statement is unchanged - same where, same data, same predicate - so zero still means exactly what this reason says it means; what moved is the type of the handle the write is made on, from `any` to `Prisma.TransactionClient`, which is the cut's point.",
    fnHash: "f5b05c78b15171c2",
    claimHash: "3e7078475b477582",
  },
  {
    rule: "A",
    file: "apps/order-service/src/controllers/order/payment.ts",
    fn: "recordPlatformFee",
    stmt:
      "prisma.orders.updateMany({ where: { id: share.id, status: \"pending_payment\" }, data: { platformFeeMinor: share.feeMinor, platformFeeRecordedAt: new Date(), fundsHeldBy, }, })",
    reason:
      "Writes the per-order fee share, the marker that says the fee was written, and who is holding the money, all in one write so the three cannot disagree. A miss means the order completed or vanished between read and write; the intent-level fee is still recorded by recordPlatformFee and the admin list prints feeRecorded:false, so the gap is visible rather than silent. A missed fundsHeldBy is the same gap: the order reads as one paid before the switch, which keeps its money out of the seller's wallet rather than counting money the platform does not hold. A missed marker is the same gap again, read the other way: the fee stays unknown rather than being counted as a waived commission the shop was never granted.",
    fnHash: "6fa2a66e7e5ea57b",
    claimHash: "841ac9da388fb1ca",
  },
  {
    rule: "A",
    file: "apps/order-service/src/controllers/order/payment.ts",
    fn: "createPaymentIntent",
    stmt:
      "prisma.orders.updateMany({ where: { sessionId, status: \"pending_payment\", AND: [unset(\"paymentIntentId\")] }, data: { paymentIntentId: paymentIntent.id }, })",
    reason:
      "What makes a session hold one intent is the idempotency key on the Stripe call above (pi-<session>-<amount>, and pi-<session>-<amount>-replacing-<intent> for a replacement), not this where: a changed total mints a second intent on purpose and this write stamps it only on the orders that still carry no intent, so the attach does land a second time in one session when the total changed. What this where guarantees is at most one attach per order, through the absent-intent arm. So a miss means every order in this session already carries an intent or is no longer pending_payment. It can also mean a cancellation closed the orders between the Stripe mint and this write, which is why the live-order re-check after the mint counts pending and abandoned orders again and, when none is left to pay for, cancels the intent and answers 409 with checkout_closed, logging a cancel that fails because the intent is then payable and somebody has to know. Without that re-check the miss leaves a payable intent attached to nothing while the handler hands the buyer a client secret. The case is pinned by the spec case named \"cancels an intent it minted after the orders closed underneath it\" in tests/unit/create-payment-intent.spec.ts, which asserts paymentIntents.cancel with pi_1 and a 409; the name, not a line number, because the number drifts. The function also decides `fundsHeldBy` for the fee it records, now from the intent's own `transfer_data.destination` rather than from whether it carries an application fee: an intent minted before the charge moved onto the platform account can carry a fee that floored to zero and still transfer the sale to the seller, and reading the fee as a proxy recorded the platform as the holder of money it never holds. The hash moved again on 2026-12-13, and this entry was re-read on that move: the fee write's retry predicate in this function now delegates to the shared isWriteConflict plus a local isConnectionFailure, so the conflict arms are no longer a thirteenth copy of that rule and the connection arms are named for the different fact they are. That is a change to the predicate above the guarded write, not to this statement: the where is still the session id, the pending_payment status and the absent-intent arm, the data is still the intent id, and zero still means the orders already carry an intent or are no longer pending_payment. The hash moved again on 2026-12-15, and this entry was re-read on that move: the two refusal sentences at the top of this function - the missing checkout, and the checkout started by another account - now come from money-refusal-copy.ts instead of being written inline. Both return before the mint, so neither reaches this write: the where is still the session id, the pending_payment status and the absent-intent arm, the data is still the intent id, and zero still means the orders already carry an intent or are no longer pending_payment. The hash moved on 2026-12-31 for row 3403, and this entry was re-read on that move: a card-switch refusal is now the first statement of this function, answering 403 before the session is read. It returns before the mint and never reaches this write - the where is still the session id, the pending_payment status and the absent-intent arm, the data is still the intent id, and zero still means the orders already carry an intent or are no longer pending_payment. Re-read on 2027-01-01, when the commission's base moved: the charge now takes the platform's cut and the minimum order on the session's `goodsTotal` instead of on `totalAmount`, because delivery was added to the total and postage is not sales - the shop hands that money to a carrier. That is two locals above this write and the two comparisons that read them; the guarded statement here is byte-identical, its where still the session id, the pending status and the absent-intent arm, its data still the one intent id, so a miss still means every order in this session already carries an intent or is no longer pending_payment. The hash moved because the function body around the statement did - twice in this cut, first for the base move and then again when the session gained a declared type and the cast came off the read, which is inside this function.",
    fnHash: "b66dda7bf2cf596f",
    claimHash: "541cf4cb3ca7791a",
  },
  {
    rule: "A",
    file: "apps/order-service/src/jobs/case-sweep.job.ts",
    fn: "recordStranded",
    stmt:
      "db.order_cases.updateMany({ where: { id: caseId, AND: [unset(\"freezeRefusedAt\")] }, data: { freezeRefusedAt: now, freezeRefusedReason: reason }, })",
    reason:
      "Records a case the sweep can never freeze, once, and the guarded statement is the record. `freezeRefusedAt` unset means nobody has recorded this case yet, so a zero means another pass - or a concurrent one - stamped it first, and that pass is the one that pushed the id into its run summary and logged the line: this pass saying nothing is the dedupe working rather than a lost write, because the row it would have written is already written. A write that fails is read the same way, through the `catch` that answers null, so a failure records nothing and the case is picked up again on the next pass with the guard still unset. The count IS read here - `if (stamped?.count !== 1) return;` - and the statement still lands on this list because the write is made inside a `.then()` callback, which the reader cannot follow the count out of; this entry records that, not a discarded count. The where is the case id and the unset guard and nothing else, and the data is the two stamps, so no figure and no status can be moved by this write.",
    fnHash: "cc54e6d402e7b166",
    claimHash: "41c967ea78acc760",
  },
  {
    rule: "A",
    file: "apps/order-service/src/jobs/case-sweep.job.ts",
    fn: "retryHelpRequestNotifications",
    stmt:
      "prisma.help_requests.updateMany({ where: { id: request.id, sellerNotifyLeaseUntil: lease }, data: { sellerNotifyLeaseUntil: null }, })",
    reason:
      "Hands the claim back, conditioned on the lease this run set. A miss means another sweep took the lease in the meantime, and clearing that run's lease is exactly what must not happen.",
    fnHash: "620370cba29c1637",
    claimHash: "db81608bd0b9bb74",
  },
  {
    rule: "A",
    file: "apps/order-service/src/jobs/order-lifecycle.job.ts",
    fn: "queueLostWebhookRefund",
    stmt:
      "db.orders.updateMany({ where: { id: order.id, status: 'abandoned', AND: [unset('paidIntentSeenAt'), notAwaitingReconciliation()], }, data: { paidIntentSeenAt: new Date() }, })",
    reason:
      "Stamps the first sighting of a charge. The function returns false either way, so a miss delays the cancel rather than allowing one. The hash moved on 2026-12-10, and this entry was re-read on that move: the close that follows this stamp now goes through recordOrderEventIn (apps/order-service/src/utils/order-events.ts) inside the same transaction, so the order's status, its stateVersion and its order_events row move together. That is the close, not this write: the where is still the id, status 'abandoned' and the two arms, the data is still the paidIntentSeenAt stamp, and a miss still only delays the cancel. Re-read on 2026-12-28, when the close that follows this stamp began carrying the figure its own decision proves (`refundOwedMinor`, its source and its base): this entry pins the stamp above, whose where and data are unchanged, and the count of that stamp is still not read because a miss only delays the cancel.",
    fnHash: "298bd9bcd2fa64b3",
    claimHash: "afe34d34810e3793",
  },
  {
    rule: "A",
    file: "apps/order-service/src/jobs/order-lifecycle.job.ts",
    fn: "markSweepAttempt",
    stmt:
      "prisma.orders.updateMany({ where: { id: orderId }, data: { sweepAttemptedAt: new Date() }, })",
    reason:
      "The write already sits in its own try/catch that logs a warning, so a thrown stamp cannot abort the sweep; this entry covers the other case, a write that matches zero rows and throws nothing. A zero match here needs the row to be gone between the read that produced orderId and this stamp, and a row that is gone has already left the sweep's own query, so the cost is bounded by that race rather than repeating on every run: the next run does not see the order at all. Nothing records the miss and nothing needs to, because there is no work left to repeat. Delete the entry if the sweep ever stops being a skip.",
    fnHash: "b686a666a5fb6052",
    claimHash: "2fd715084e4efa0f",
  },
  {
    rule: "A",
    file: "apps/order-service/src/jobs/order-lifecycle.job.ts",
    fn: "sweepAbandonedOrders",
    stmt:
      "prisma.orders.updateMany({ where: { id: stale.id, status: 'abandoned', AND: [notAwaitingReconciliation()] }, data: { paymentIntentId: null }, })",
    reason:
      "Clears an intent on a stale abandoned order so the same charge cannot be attached twice. A miss leaves the intent, which is the safe direction. The hash moved on 2026-12-10, and this entry was re-read on that move: the batch close of refunded abandoned orders below this write now runs one order at a time, each through withOrderEvent, so every close carries its own event and its own stateVersion bump instead of one updateMany over the set. That is the close, not this write: the where here is still the stale order's id, status 'abandoned' and notAwaitingReconciliation, the data is still paymentIntentId: null, and a miss still leaves the intent, which is the safe direction. Re-read on 2026-12-28, when the lost-webhook queue write in this file began carrying the figure its own decision proves: this entry pins the intent clear below it, whose where and data are unchanged, and a miss here still leaves the intent rather than attaching a second charge.",
    fnHash: "de6133a14f3e2a53",
    claimHash: "acc6a6dbddb4330e",
  },
  {
    rule: "A",
    file: "apps/product-service/src/controllers/product/images.ts",
    fn: "deleteProductImage",
    stmt:
      "prisma.images.deleteMany({ where: { file_id: fileId, OR: [{ shopId }, { products: { shopId } }], }, })",
    reason:
      "Deletes this shop's records for a file already deleted at ImageKit. A miss means the row is already gone.",
    fnHash: "303e4e3d7cf4833e",
    claimHash: "e052983a4626fb3f",
  },
  {
    rule: "A",
    file: "apps/product-service/src/jobs/product-cron.job.ts",
    fn: "purgeDoomedProducts",
    stmt:
      "tx.stock_reservations.deleteMany({ where: { productId: { in: purged }, state: { in: [\"released\", \"committed\"] }, }, })",
    reason:
      "Removes terminal reservation rows for products this run just hard-deleted. A miss means there are none, or the product came back and its rows are kept. Re-read on 2026-12-20, when this cut typed the transaction callback in this function: the guarded statement is unchanged - same where, same data, same predicate - so zero still means exactly what this reason says it means; what moved is the type of the handle the write is made on, from `any` to `Prisma.TransactionClient`, which is the cut's point.",
    fnHash: "70a40592f0b1500a",
    claimHash: "b2a1cfae6ae3ce6a",
  },
  {
    rule: "A",
    file: "apps/product-service/src/services/abandoned-cart.service.ts",
    fn: "removeAbandonedCartRecord",
    stmt:
      "prisma.abandoned_carts.deleteMany({ where: { userId, emailOptOut: false }, })",
    reason:
      "Deletes the reminder record of a buyer who has not opted out. A miss means there is no record to delete.",
    fnHash: "12ea34f0a34669de",
    claimHash: "6b9048724386b066",
  },
  {
    rule: "A",
    file: "apps/product-service/src/services/abandoned-cart.service.ts",
    fn: "removeAbandonedCartRecord",
    stmt:
      "prisma.abandoned_carts.updateMany({ where: { userId, emailOptOut: true }, data: { emailSentAt: null, emailCount: 0 }, })",
    reason:
      "Resets the reminder history on the opt-out row, which is kept. A miss means there is no opt-out row.",
    fnHash: "12ea34f0a34669de",
    claimHash: "64395e86fd71184c",
  },
  {
    rule: "A",
    file: "apps/product-service/src/services/abandoned-cart.service.ts",
    fn: "releaseAbandonedCartClaim",
    stmt:
      "prisma.abandoned_carts.updateMany({ where: { userId, emailLeaseUntil: lease }, data: { emailLeaseUntil: null }, })",
    reason:
      "Releases the email lease only if it still holds the lease this run took. A miss means another run owns it now, and clearing that run's lease is what this must not do.",
    fnHash: "46836c64e8ec63ba",
    claimHash: "e026bb406d6f57cb",
  },
  {
    rule: "A",
    file: "apps/seller-service/src/controllers/seller/notifications.ts",
    fn: "markAllSellerNotificationsAsRead",
    stmt:
      "prisma.notifications.updateMany({ where: { receiverId: sellerId, status: \"Unread\", }, data: { status: \"Read\" }, })",
    reason:
      "Marks this seller's unread notifications read. A miss means there were none.",
    fnHash: "484181e6d297f0b9",
    claimHash: "7dcc48d9b8e663b9",
  },
  {
    rule: "A",
    file: "apps/order-service/src/utils/case-release.ts",
    fn: "writeReleaseMark",
    stmt:
      "db.orders.updateMany({ where: input.reason === null ? { id: input.orderId, AND: [{ releaseRefusedReason: { isSet: true } }] } : { id: input.orderId }, data: input.reason === null ? { releaseRefusedAt: null, releaseRefusedReason: null, releaseRefusedCaseId: null } : { releaseRefusedAt: input.now, releaseRefusedReason: input.reason, releaseRefusedCaseId: input.caseId, }, })",
    reason:
      "Writing the refusal mark on an order, and clearing it, one document at a time by id. Zero matches means the order was never marked (the clear, which is the ordinary case) or that it vanished between the read above this write and the write itself (the stamp) - the refusal is logged with its reason either way, the sweep asks again, and no decision is taken from this count.",
    fnHash: "7d9afd4f2f583a2e",
    claimHash: "b9de929b966f35df",
  },
];

// ---------------------------------------------------------------------------
// Text helpers. Every one of them preserves length and line numbers: the code
// is blanked, never cut, so an offset found in the masked copy is the offset a
// reader can point at in the file.
// ---------------------------------------------------------------------------

// A name interpolated into a pattern has to be literal, so escape every
// character a regex reads as syntax. `$` is the one that turns up in real
// identifiers, but escaping the whole set is what keeps the interpolation from
// ever meaning more than the name it came from.
function escapeForRegExp(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function blankStrings(src) {
  const out = src.split("");
  let quote = null;
  for (let i = 0; i < src.length; i++) {
    const c = src[i];
    if (quote) {
      if (c === "\\") {
        out[i] = " ";
        if (i + 1 < src.length) {
          out[i + 1] = " ";
          i++;
        }
        continue;
      }
      if (c === quote) {
        quote = null;
        continue;
      }
      if (c !== "\n") out[i] = " ";
      continue;
    }
    if (c === '"' || c === "'" || c === "`") quote = c;
  }
  return out.join("");
}

// The mask above blanks a template literal whole, which is what a reader that
// walks braces and finds calls needs: `${...}` is code, but the span it sits in
// is not. A read is decided differently - by looking for `result.count` in the
// text between the call and the end of its function - and there the template's
// prose is what has to be invisible, not its code. So this second mask keeps the
// code inside `${...}` and blanks the template text and the ordinary strings
// around it. Length and line numbers are preserved the same way, and the `${`
// and its closing `}` are kept so the braces a reader walks still balance even
// when the expression holds an object literal or a nested template.
// Whether the quote at `at` sits inside a regex literal's character class.
//
// A class holding both quotes - `['"]` - is written after a `)` as often as not, and
// there a `/` reads as a division, so the class is read as code and its first quote
// opens a string that closes at the second one. Everything between them is blanked,
// and a counted write written after the class is a write this checker cannot see.
// A class belongs to a regex when a slash sits before it on the same line.
function insideRegexClass(src, at) {
  let open = -1;
  for (let j = at - 1; j >= 0 && src[j] !== "\n"; j -= 1) {
    if (src[j] === "]") return false;
    if (src[j] === "[") {
      open = j;
      break;
    }
  }
  if (open < 0) return false;
  for (let j = open - 1; j >= 0 && src[j] !== "\n"; j -= 1) if (src[j] === "/") return true;
  return false;
}

function blankStringsKeepingExpressions(src) {
  const out = src.split("");
  const blank = (i) => {
    if (src[i] !== "\n") out[i] = " ";
  };
  // One frame per open template literal, plus the frame for the file itself:
  // `code` is code, `template` is prose, and a `${` opens code inside prose.
  const stack = [{ kind: "code", depth: 0 }];
  let quote = null;
  // A regex body is blanked like a string, because a `{` inside one is not a
  // brace and a count cannot be read from it. Only a `/` that cannot be a
  // division starts one: after an operator, an opening bracket or a comma.
  let prev = "";
  let inClass = false;
  for (let i = 0; i < src.length; i++) {
    const c = src[i];
    const top = stack[stack.length - 1];
    if (quote === "/") {
      blank(i);
      if (c === "\\") {
        if (i + 1 < src.length) blank(++i);
      } else if (c === "[" && !inClass) {
        inClass = true;
      } else if (c === "]" && inClass) {
        inClass = false;
      } else if (c === "/" && !inClass) {
        quote = null;
        prev = "/";
      }
      continue;
    }
    if (quote) {
      // The quote that closes the string stays, the way the structural mask
      // leaves it: an offset that lands on a quote is a delimiter, not content.
      if (c === quote) {
        quote = null;
        continue;
      }
      blank(i);
      if (c === "\\" && i + 1 < src.length) blank(++i);
      continue;
    }
    if (top.kind === "template") {
      if (c === "\\") {
        blank(i);
        if (i + 1 < src.length) blank(++i);
      } else if (c === "`") {
        stack.pop();
      } else if (c === "$" && src[i + 1] === "{") {
        stack.push({ kind: "code", depth: 1 });
        i++;
      } else {
        blank(i);
      }
      continue;
    }
    if (c === '"' || c === "'") {
      // Regex text, not a string opener, when the quote is inside a character class.
      if (insideRegexClass(src, i)) blank(i);
      else quote = c;
    } else if (c === "`") {
      stack.push({ kind: "template" });
    } else if (c === "/" && !/[\w$)\]}]/.test(prev)) {
      quote = "/";
      inClass = false;
    } else if (c === "{") {
      top.depth++;
    } else if (c === "}") {
      top.depth--;
      if (top.depth === 0 && stack.length > 1) stack.pop();
    }
    if (!/\s/.test(c)) prev = c;
  }
  return out.join("");
}

function lineIndex(text) {
  const starts = [0];
  for (let i = 0; i < text.length; i++) if (text[i] === "\n") starts.push(i + 1);
  return (offset) => {
    let lo = 0;
    let hi = starts.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (starts[mid] <= offset) lo = mid;
      else hi = mid - 1;
    }
    return lo + 1;
  };
}

function lineOffset(lines, index) {
  let offset = 0;
  for (let i = 0; i < index; i++) offset += lines[i].length + 1;
  return offset;
}

// The spans of each top-level entry inside the bracket at `open`. Masked text,
// so a comma in a string or a nested call cannot split an entry.
function topLevelSpans(masked, open) {
  const spans = [];
  let depth = 0;
  let start = open + 1;
  for (let i = open; i < masked.length; i++) {
    const c = masked[i];
    if (c === "{" || c === "[" || c === "(") depth++;
    else if (c === "}" || c === "]" || c === ")") {
      depth--;
      if (depth === 0) {
        spans.push([start, i]);
        return spans;
      }
    } else if (c === "," && depth === 1) {
      spans.push([start, i]);
      start = i + 1;
    }
  }
  return spans;
}

function matching(masked, open, openChar, closeChar) {
  let depth = 0;
  for (let i = open; i < masked.length; i++) {
    if (masked[i] === openChar) depth++;
    else if (masked[i] === closeChar) {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

// The entries of an object literal as { key, value, valueAt }. `key` is null
// for a spread or anything else this reader cannot name; `valueAt` is the
// offset the value starts at, so the caller can read a nested object.
function objectEntries(masked, code, open) {
  const entries = [];
  for (const [start, end] of topLevelSpans(masked, open)) {
    const text = code.slice(start, end).trim();
    const view = masked.slice(start, end).trim();
    if (!text) continue;
    const trimmedAt = start + (masked.slice(start, end).length - masked.slice(start, end).trimStart().length);
    if (view.startsWith("...")) {
      let spreadAt = trimmedAt + 3;
      while (spreadAt < masked.length && /\s/.test(masked[spreadAt])) spreadAt++;
      entries.push({ key: null, value: text.slice(3).trim(), valueAt: spreadAt });
      continue;
    }
    const m = view.match(/^(["']?)([\w$]+)\1\s*:/);
    if (!m) {
      const shorthand = /^[\w$]+$/.test(view);
      entries.push({ key: shorthand ? view : null, value: text, valueAt: shorthand ? trimmedAt : -1 });
      continue;
    }
    let valueAt = trimmedAt + m[0].length;
    while (valueAt < masked.length && /\s/.test(masked[valueAt])) valueAt++;
    entries.push({ key: m[2], value: text.slice(m[0].length).trim(), valueAt });
  }
  return entries;
}

// ---------------------------------------------------------------------------
// Shapes the reader follows
//
// A where or a data side is not always an object literal at the call. Three
// other shapes say the same thing, and leaving them unread is what put "cannot
// read" on three real findings - the line that gets allow-listed as a lie,
// because the entry then records a decision nobody made about code nobody saw.
//
//   - a variable holding the object, declared above the write;
//   - a helper call that returns the object, which is how this repo shares a
//     filter so two sites cannot drift (withProductNotDeleted,
//     orderMarkClearWhere);
//   - a ternary of two of the above, which is how a write picks between two
//     sets of fields.
//
// Anything else stays unreadable, and an unreadable write is still a finding:
// the reader fails closed. A helper that cannot be resolved is unreadable even
// when its argument is a literal, because a helper may add a guard the argument
// does not show - assuming otherwise would turn "cannot read" into "not
// guarded", which is a silent drop.
//
// A helper is read from its returned object literal, found anywhere in the
// scanned tree by name. Two definitions of one name are ambiguous and resolve to
// nothing. A spread inside the returned literal is not followed: the guard is
// only as specific as the keys the helper itself writes, which is enough to say
// whether a state condition is there and not enough to say what it compares.

function unreadableShape(kind) {
  return kind === "where" ? { readable: false, guarded: true } : { readable: false, state: true };
}

// The end of the value expression at `at`: the first comma or closing brace that
// belongs to the enclosing object rather than to the value.
function valueEnd(masked, at) {
  let depth = 0;
  for (let i = at; i < masked.length; i++) {
    const c = masked[i];
    if (c === "(" || c === "[" || c === "{") depth++;
    else if (c === ")" || c === "]") depth--;
    else if (c === "}") {
      if (depth === 0) return i;
      depth--;
    } else if (c === "," && depth === 0) return i;
  }
  return masked.length;
}

// The `?` of a ternary at the top level of `view`, or -1.
function ternaryQuestion(view) {
  let depth = 0;
  for (let i = 0; i < view.length; i++) {
    const c = view[i];
    if (c === "(" || c === "[" || c === "{") depth++;
    else if (c === ")" || c === "]" || c === "}") depth--;
    else if (depth === 0 && c === "?") return i;
  }
  return -1;
}

// The `:` that belongs to the `?` at `q`, skipping nested ternaries.
function ternaryColon(view, q) {
  let depth = 0;
  let nested = 0;
  for (let i = q + 1; i < view.length; i++) {
    const c = view[i];
    if (c === "(" || c === "[" || c === "{") depth++;
    else if (c === ")" || c === "]" || c === "}") depth--;
    else if (depth === 0 && c === "?") nested++;
    else if (depth === 0 && c === ":") {
      if (nested === 0) return i;
      nested--;
    }
  }
  return -1;
}

// The offset of the initializer in `const NAME = ...` above `before`, or -1.
// The initializer is followed wherever it goes: a literal, a call, a ternary.
function declarationBefore(masked, before, name) {
  const pattern = new RegExp("(?:^|[^\\w$.])(?:const|let|var)\\s+" + name + "\\s*=\\s*", "g");
  const text = masked.slice(0, before);
  let found = -1;
  let m;
  while ((m = pattern.exec(text))) found = m.index + m[0].length;
  return found;
}

// The end of the expression that starts at `at`: the `;` that closes the
// statement, or the line break that ends it when the next line does not continue
// it. A ternary written across lines continues, so `?` and `:` at the start of a
// line keep it open.
function expressionEnd(masked, at) {
  let depth = 0;
  for (let i = at; i < masked.length; i++) {
    const c = masked[i];
    if (c === "(" || c === "[" || c === "{") depth++;
    else if (c === ")" || c === "]" || c === "}") depth--;
    else if (c === ";" && depth <= 0) return i;
    else if (c === "\n" && depth <= 0) {
      let j = i + 1;
      while (j < masked.length && /\s/.test(masked[j])) j++;
      if (!/^[.?:+\-*/&|,]/.test(masked[j] || "")) return i;
    }
  }
  return masked.length;
}

// The expression a helper returns, or null when the body has no return in it.
// Kept as text rather than as an object literal because a helper may return a
// ternary and one branch is still the guard - tokenVersionGuard is exactly that.
function returnedExpression(masked, code, bodyOpen) {
  const close = matching(masked, bodyOpen, "{", "}");
  if (close < 0) return null;
  const body = masked.slice(bodyOpen, close);
  const m = body.match(/\breturn\b/);
  if (!m) return null;
  let start = bodyOpen + m.index + m[0].length;
  while (start < masked.length && /\s/.test(masked[start])) start++;
  return code.slice(start, expressionEnd(masked, start)).trim();
}

// Every name in the tree that holds or returns an expression, plus the aliases
// (`export const withProductNotDeleted = withNotDeleted;`). A name defined twice
// with different bodies is ambiguous and resolves to nothing.
function collectHelpers(sources) {
  const defs = new Map();
  const touch = (name) => {
    if (!defs.has(name)) defs.set(name, { bodies: new Set(), aliases: new Set() });
    return defs.get(name);
  };
  const addBody = (name, body) => {
    // An array literal is never a where or a data side; a same-named constant
    // that holds one would otherwise make the real helper ambiguous.
    if (body && !body.startsWith("[")) touch(name).bodies.add(body);
  };

  for (const { source } of sources) {
    const code = stripComments(source);
    const masked = blankStrings(code);

    // const NAME = { ... }
    for (const m of masked.matchAll(/(?:export\s+)?(?:const|let|var)\s+([\w$]+)\s*=\s*\{/g)) {
      const open = m.index + m[0].length - 1;
      const close = matching(masked, open, "{", "}");
      if (close > open) addBody(m[1], code.slice(open, close + 1));
    }

    // const NAME = (...) => <expression>, => ({ ... }) or => { ... return ... }
    //
    // The return type between the parameters and the arrow is optional and is skipped rather than
    // required to be absent. It used to be required: the matcher looked for `=>` directly after
    // `)`, so annotating a helper's return type made it unreadable, and every claim hash resting on
    // it went with it. That is what turned three green entries into three PROBLEMs when
    // withNotDeleted's return type was written down - a guard whose reading depends on a signature
    // being inferred breaks the first time somebody annotates one. A type that carries `=`, `;`,
    // `{` or `}` - an object type or a default - is still not matched here, and that is the
    // boundary: this reads declarations it can see the shape of, and refuses the rest.
    for (const m of masked.matchAll(
      /(?:export\s+)?(?:const|let|var)\s+([\w$]+)\s*=\s*(?:async\s*)?(?:\([^()]*\)|[\w$]+)\s*(?::\s*[^=;{}]*?\s*)?=>/g
    )) {
      let i = m.index + m[0].length;
      while (i < masked.length && /\s/.test(masked[i])) i++;
      if (masked[i] === "(") {
        i++;
        while (i < masked.length && /\s/.test(masked[i])) i++;
        if (masked[i] === "{") {
          const close = matching(masked, i, "{", "}");
          if (close > i) addBody(m[1], code.slice(i, close + 1));
        }
        continue;
      }
      if (masked[i] === "{") addBody(m[1], returnedExpression(masked, code, i));
      else addBody(m[1], code.slice(i, expressionEnd(masked, i)).trim());
    }

    // function NAME(...) { ... return ... }
    for (const m of masked.matchAll(/(?:export\s+)?(?:async\s+)?function\s+([\w$]+)\s*\([^()]*\)[^{]*\{/g)) {
      const open = m.index + m[0].length - 1;
      addBody(m[1], returnedExpression(masked, code, open));
    }

    // const NAME = OTHER;
    for (const m of masked.matchAll(/(?:export\s+)?(?:const|let|var)\s+([\w$]+)\s*=\s*([\w$]+)\s*;?\s*$/gm)) {
      if (m[1] !== m[2]) touch(m[1]).aliases.add(m[2]);
    }
  }

  return defs;
}

function helperBody(name, helpers, seen = new Set()) {
  const def = helpers.get(name);
  if (!def || seen.has(name)) return null;
  if (def.bodies.size === 1) return [...def.bodies][0];
  if (def.bodies.size > 1) return null;
  seen.add(name);
  for (const alias of def.aliases) {
    const body = helperBody(alias, helpers, seen);
    if (body) return body;
  }
  return null;
}

// A write whose result is `return`ed is read by whoever calls the function, one
// hop out. This follows that hop and no further: the write counts as read when
// the value it is returned into is assigned to a name whose `.count` is read in
// the caller's own scope. Anything more indirect stays a finding, because
// "returned" on its own is not evidence that anybody looked.
// The name an arrow function is assigned to (`const bumpExistingLine = () => ...`),
// or null when it is anonymous.
function arrowName(masked, arrowPos) {
  let i = arrowPos - 1;
  while (i >= 0 && /\s/.test(masked[i])) i--;
  if (masked[i] === ")") {
    let depth = 0;
    for (; i >= 0; i--) {
      if (masked[i] === ")") depth++;
      else if (masked[i] === "(") {
        depth--;
        if (depth === 0) {
          i--;
          break;
        }
      }
    }
  } else {
    while (i >= 0 && /[\w$]/.test(masked[i])) i--;
  }
  while (i >= 0 && /\s/.test(masked[i])) i--;
  if (i < 0 || masked[i] !== "=") return null;
  i--;
  while (i >= 0 && /\s/.test(masked[i])) i--;
  const end = i + 1;
  while (i >= 0 && /[\w$]/.test(masked[i])) i--;
  const name = masked.slice(i + 1, end);
  if (!name) return null;
  if (!/(?:const|let|var)\s+$/.test(masked.slice(Math.max(0, i - 10), i + 1))) return null;
  return name;
}

function returnedCountRead(masked, readable, lines, at, close) {
  const gapStart = Math.max(
    masked.lastIndexOf(";", at),
    masked.lastIndexOf("{", at),
    masked.lastIndexOf("}", at)
  );
  const gap = masked.slice(gapStart + 1, at);
  // `return <write>` hands the result out; so does an arrow written with the
  // write as its body, which returns it without the keyword.
  if (!/\breturn\b/.test(gap) && !/=>\s*$/.test(gap)) return false;

  const receivers = [];
  // The function the return sits in: the nearest `=>` above it, else the nearest
  // named declaration.
  let arrow = -1;
  if (/=>\s*$/.test(gap)) {
    arrow = masked.lastIndexOf("=>", at);
    const name = arrow >= 0 ? arrowName(masked, arrow) : null;
    if (name) {
      const pattern = new RegExp(
        "(?:const|let|var)\\s+([\\w$]+)\\s*=\\s*(?:await\\s+)?" + escapeForRegExp(name) + "\\s*\\(",
        "g"
      );
      let m;
      while ((m = pattern.exec(masked))) {
        const callerScope = enclosingFunction(masked, lines, lineIndex(readable)(m.index + m[0].length) - 1, m.index + m[0].length);
        if (readsCount(readable, m.index + m[0].length, callerScope.end, m[1], false)) return true;
      }
      return false;
    }
  }
  {
    let depth = 0;
    for (let i = at; i >= 0; i--) {
      const c = masked[i];
      if (c === ")" || c === "]" || c === "}") depth++;
      else if (c === "(" || c === "[" || c === "{") {
        if (depth > 0) {
          depth--;
          continue;
        }
        // The brace that opens an arrow's body: the arrow is what returns.
        if (c === "{") {
          let j = i - 1;
          while (j >= 0 && /\s/.test(masked[j])) j--;
          if (j >= 1 && masked.startsWith("=>", j - 1)) arrow = j - 1;
        }
        break;
      }
    }
  }

  if (arrow >= 0) {
    // The arrow is an argument of a call: the receiver is the name that call's
    // result is assigned to.
    let open = -1;
    let depth = 0;
    for (let i = arrow - 1; i >= 0; i--) {
      const c = masked[i];
      if (c === ")" || c === "]" || c === "}") depth++;
      else if (c === "(" || c === "[" || c === "{") {
        if (depth === 0) {
          open = i;
          break;
        }
        depth--;
      }
    }
    if (open > 0) {
      const before = masked.slice(Math.max(0, open - 240), open);
      const m = before.match(/(?:const|let|var)\s+([\w$]+)\s*=\s*(?:await\s+)?[\w$.\s]+$/);
      if (m) receivers.push({ name: m[1], from: open });
    }
  }

  // A named function: whoever calls it and keeps the result.
  const scope = enclosingFunction(masked, lines, lineIndex(readable)(at) - 1, at);
  if (!receivers.length && scope.name && scope.name !== "<top level>") {
    const pattern = new RegExp(
      "(?:const|let|var)\\s+([\\w$]+)\\s*=\\s*(?:await\\s+)?" + escapeForRegExp(scope.name) + "\\s*\\(",
      "g"
    );
    let m;
    while ((m = pattern.exec(masked))) receivers.push({ name: m[1], from: m.index + m[0].length });
  }

  for (const receiver of receivers) {
    const callerScope = enclosingFunction(masked, lines, lineIndex(readable)(receiver.from) - 1, receiver.from);
    if (readsCount(readable, receiver.from, callerScope.end, receiver.name, false)) return true;
  }
  return false;
}

// What a where or a data side says, following the three shapes above.
function readShape(masked, code, at, kind, helpers, depth = 0, loose = false) {
  while (at >= 0 && at < masked.length && /\s/.test(masked[at])) at++;
  if (at < 0 || at >= masked.length) return unreadableShape(kind);
  if (masked[at] === "{") {
    return kind === "where"
      ? readWhere(masked, code, at, { loose, helpers })
      : readData(masked, code, at, { loose });
  }
  if (depth > 4) return unreadableShape(kind);
  const view = masked.slice(at, valueEnd(masked, at));

  const question = ternaryQuestion(view);
  if (question >= 0) {
    const colon = ternaryColon(view, question);
    if (colon < 0) return unreadableShape(kind);
    const left = readShape(masked, code, at + question + 1, kind, helpers, depth + 1, loose);
    const right = readShape(masked, code, at + colon + 1, kind, helpers, depth + 1, loose);
    return kind === "where"
      ? { readable: left.readable && right.readable, guarded: left.guarded || right.guarded }
      : { readable: left.readable && right.readable, state: left.state || right.state };
  }

  if (masked[at] === "(") {
    // A parenthesised expression says what the expression inside says.
    const close = matching(masked, at, "(", ")");
    if (close < 0) return unreadableShape(kind);
    return readShape(masked, code, at + 1, kind, helpers, depth + 1, loose);
  }

  const identifier = view.match(/^\s*([\w$]+)\s*$/);
  if (identifier) {
    const start = declarationBefore(masked, at, identifier[1]);
    if (start >= 0 && start < at) {
      return readShape(masked, code, start, kind, helpers, depth + 1, loose);
    }
    return unreadableShape(kind);
  }

  const call = view.match(/^\s*([\w$.]+)\s*\(/);
  if (call) {
    const body = helperBody(call[1].split(".").pop(), helpers);
    if (!body) return unreadableShape(kind);
    const fromHelper = readShape(blankStrings(body), body, 0, kind, helpers, depth + 1, true);
    let first = at + view.indexOf("(") + 1;
    while (first < masked.length && /\s/.test(masked[first])) first++;
    const fromArgument =
      masked[first] === "{"
        ? kind === "where"
          ? readWhere(masked, code, first, { helpers })
          : readData(masked, code, first)
        : null;
    const readable = fromHelper.readable && (!fromArgument || fromArgument.readable);
    return kind === "where"
      ? { readable, guarded: fromHelper.guarded || Boolean(fromArgument && fromArgument.guarded) }
      : {
          readable,
          state: fromHelper.state || Boolean(fromArgument && fromArgument.state),
          spread: Boolean(fromHelper.spread || (fromArgument && fromArgument.spread)),
        };
  }

  return unreadableShape(kind);
}

function normalise(text) {
  return text.replace(/\s+/g, " ").trim();
}

// ---------------------------------------------------------------------------
// What the write is
// ---------------------------------------------------------------------------

// A where that is only selectors cannot be in the wrong state; anything else
// can. readable is false when the where is not an object literal.
function readWhere(masked, code, open, { loose = false, helpers = new Map() } = {}) {
  const entries = objectEntries(masked, code, open);
  if (entries.length === 0) return { readable: true, guarded: false, unconditional: true };
  for (const entry of entries) {
    if (entry.key === null) {
      // A spread in a helper's own returned literal is the caller's where coming
      // back in; its keys are read at the call site.
      if (loose) continue;
      // Otherwise follow what is spread. A spread that cannot be resolved is
      // unreadable for the same reason an unresolvable helper is: it may carry
      // the guard, and calling it unguarded would drop the write silently.
      const spread = readShape(masked, code, entry.valueAt, "where", helpers);
      if (!spread.readable) return { readable: false, guarded: true };
      if (spread.guarded) return { readable: true, guarded: true };
      continue;
    }
    if (/^(AND|OR|NOT)$/.test(entry.key)) return { readable: true, guarded: true };
    // A selector says which rows, whatever it is compared with: id: { in: ids }
    // and productId: { in: purged } are still only a list of rows.
    if (SELECTOR_KEY.test(entry.key)) continue;
    return { readable: true, guarded: true };
  }
  return { readable: true, guarded: false };
}

function readData(masked, code, open, { loose = false } = {}) {
  const entries = objectEntries(masked, code, open);
  if (entries.length === 0) return { readable: true, state: false };
  for (const entry of entries) {
    if (entry.key === null) {
      // A spread inside a helper's returned data literal is a scope decision, not
      // a read: this reader does not follow what a spread carries. At this tree
      // the path is unreached, so a spread arriving here would be the first one.
      // It is reported rather than dropped, because a key this reader skipped is
      // indistinguishable from a key that was never there.
      if (loose) return { readable: false, state: true, spread: true };
      return { readable: false, state: true };
    }
    if (STATE_NAME.test(entry.key)) return { readable: true, state: true };
    if (/^\{\s*(?:increment|decrement|multiply|divide)\b/.test(entry.value)) {
      return { readable: true, state: true };
    }
  }
  return { readable: true, state: false };
}

// The file-level aliases this reader can follow: other names for a client, a
// destructured model, a method pulled off a model. Collected before any call is
// read, because a call may use an alias declared above it.
function collectAliases(masked, unreadable = []) {
  const clients = new Set(CLIENT_NAMES);
  const models = new Map();
  const methods = new Map();

  let offset = 0;
  for (const line of masked.split("\n")) {
    const at = offset;
    offset += line.length + 1;
    let m = line.match(/^\s*(?:const|let|var)\s+([\w$]+)\s*=\s*([\w$]+)\s*;?\s*$/);
    if (m && clients.has(m[2])) {
      clients.add(m[1]);
      continue;
    }
    m = line.match(/^\s*(?:const|let|var)\s*\{([^}]*)\}\s*=\s*([\w$]+)\s*;?\s*$/);
    if (m && clients.has(m[2])) {
      for (const part of m[1].split(",")) {
        const pair = part.split(":").map((item) => item.trim());
        if (!pair[0]) continue;
        models.set(pair[1] || pair[0], pair[0]);
      }
      continue;
    }
    m = line.match(
      /^\s*(?:const|let|var)\s+([\w$]+)\s*=\s*([\w$]+)\s*(?:\.\s*([\w$]+)|\[\s*["']([\w$]+)["']\s*\])\s*\.\s*(updateMany|deleteMany|update|delete)\s*;?\s*$/
    );
    if (m && clients.has(m[2])) {
      methods.set(m[1], { model: m[3] || m[4], method: m[5] });
      continue;
    }
    // The same declaration with a bracket that is not a string. It matched
    // nothing above, so the alias was never collected and every call through it
    // was invisible - not unreadable, not counted. The declaration is where the
    // model is lost, so it is reported there.
    m = line.match(
      /^\s*(?:const|let|var)\s+([\w$]+)\s*=\s*([\w$]+)\s*(\[[^\]]*\])\s*\.\s*(updateMany|deleteMany|update|delete)\s*;?\s*$/
    );
    if (m && clients.has(m[2]) && !STRING_BRACKET.test(m[3])) {
      unreadable.push({ at, method: m[4], name: m[1] });
    }
  }
  return { clients, models, methods };
}

// The function a line sits in, and where that function's body ends. The nearest
// enclosing declaration wins, so a write inside a helper is keyed to the helper
// and not to the route that calls it.
const FUNCTION_PATTERNS = [
  /^\s*(?:export\s+)?(?:default\s+)?(?:async\s+)?function\s+([\w$]+)/,
  /^\s*(?:export\s+)?(?:const|let|var)\s+([\w$]+)\s*=\s*(?:async\s*)?(?:function\b|\()/,
  /^\s*(?:export\s+)?(?:const|let|var)\s+([\w$]+)\s*=\s*(?:async\s*)?[\w$]+\s*=>/,
  // A job is a name assigned to a scheduler call that takes the worker as its
  // last argument: const x = scheduleJob("name", "cron", trackedRun("y", async () => {.
  /^\s*(?:export\s+)?(?:const|let|var)\s+([\w$]+)\s*=\s*[\w$.]+\s*\(/,
  /^\s*([\w$]+)\s*=\s*(?:async\s*)?(?:function\b|\()/,
];

const NOT_A_NAME = /^(?:if|for|while|switch|catch|return|await|typeof|new)$/;

// A file can declare the same name twice - two closures called claimAndRestock in
// one controller - and then the name alone does not say which write this is. The
// first declaration of a repeated name is `name#1`, the second `name#2`, so an
// entry can name one of them. A name declared once is returned bare, so nothing
// that is unambiguous changes shape.
//
// The ordinal is positional, which is the point and the risk: it is stable while
// the same-named declarations stay in order, and an entry whose ordinal no longer
// lands on its statement is a dead entry. It never covers a statement whose text
// changed, because the statement is still part of the key.
function declarationCount(lines, name, from, to) {
  let seen = 0;
  for (let i = from; i <= to; i++) {
    for (const pattern of FUNCTION_PATTERNS) {
      const m = lines[i].match(pattern);
      if (m && m[1] === name) {
        seen++;
        break;
      }
    }
  }
  return seen;
}

function qualifiedName(lines, name, atLine) {
  const total = declarationCount(lines, name, 0, lines.length - 1);
  if (total <= 1) return name;
  return `${name}#${declarationCount(lines, name, 0, atLine)}`;
}

function enclosingFunction(masked, lines, index, offset) {
  for (let i = index; i >= 0; i--) {
    for (const pattern of FUNCTION_PATTERNS) {
      const m = lines[i].match(pattern);
      if (!m || !m[1] || NOT_A_NAME.test(m[1])) continue;
      const start = lineOffset(lines, i);
      // The body's brace, not the first brace: a destructured parameter list
      // opens one of its own, and `=> {` is the body while `({ a }) =>` is not.
      // The body has to belong to this declaration: stop at the end of its
      // statement, so an arrow with an expression body does not borrow the next
      // block's brace and answer for a write it does not contain.
      // The end of this declaration's own statement: the first `;` outside every
      // bracket, so a parameter's type literal (which uses semicolons) does not
      // cut the probe before the body.
      let limit = Math.min(masked.length, start + 1200);
      let depth = 0;
      for (let k = start; k < limit; k++) {
        const c = masked[k];
        if (c === "(" || c === "[" || c === "{") depth++;
        else if (c === ")" || c === "]" || c === "}") depth--;
        else if (c === ";" && depth <= 0) {
          limit = k;
          break;
        }
      }
      const probe = masked.slice(start, limit);
      const arrow = probe.match(/=>\s*\{/);
      const paren = probe.match(/\)\s*\{/);
      let open = -1;
      if (arrow && (!paren || arrow.index < paren.index)) open = start + arrow.index + arrow[0].length - 1;
      else if (paren) open = start + paren.index + paren[0].length - 1;
      if (open < 0) continue;
      // A declaration whose body does not contain the write is not the write's
      // function: an arrow with an expression body has no brace of its own, and
      // the next function's brace is not it.
      if (open < 0 || open > offset) continue;
      const close = matching(masked, open, "{", "}");
      const qualified = qualifiedName(lines, m[1], i);
      if (close < 0) return { name: qualified, start, end: masked.length };
      if (offset > close) continue;
      return { name: qualified, start, end: close };
    }
  }
  return { name: "<top level>", start: 0, end: masked.length };
}

// Is the count of the call's own result read? Scoped to the variable the call
// was assigned to and to the function it sits in, so an unrelated `result.count`
// further down the file cannot answer for it; and a line that only logs the
// count does not count as reading it, because a log records the miss instead of
// acting on it.
const LOG_STATEMENT =
  /(?:^|[^\w$])(?:console|logger|log|deps\s*\.\s*logger|req\s*\.\s*logger)\s*\.\s*[\w$]+\s*\(/;

function readsCount(code, from, to, varName, destructured) {
  if (destructured) return true;
  // `(await prisma.x.updateMany(...)).count` reads the result it was not
  // assigned to, so the parentheses between the call and the property are part
  // of the same read.
  if (/^\s*\)?\s*\.\s*count\b/.test(code.slice(from, from + 64))) return true;
  if (!varName) return false;
  const window = code.slice(from, to);
  // Handed to a helper (`claimedReminder(stamped)`) is a read this file cannot
  // follow: the result leaves the function. Counted as read, and said so in the
  // known limits.
  const handed = new RegExp("[,(]\\s*" + varName + "\\s*[,)]");
  const handAt = window.search(handed);
  if (handAt >= 0) {
    const from = Math.max(
      window.lastIndexOf(";", handAt),
      window.lastIndexOf("{", handAt),
      window.lastIndexOf("}", handAt)
    );
    if (!LOG_STATEMENT.test(window.slice(from + 1, handAt))) return true;
  }
  const pattern = new RegExp("(?:^|[^\\w$.])" + varName + "\\s*\\??\\.\\s*count\\b", "g");
  let m;
  while ((m = pattern.exec(window))) {
    const at = m.index + m[0].lastIndexOf(varName);
    const before = window.slice(0, at);
    const statementStart = Math.max(before.lastIndexOf(";"), before.lastIndexOf("{"), before.lastIndexOf("}"));
    if (LOG_STATEMENT.test(window.slice(statementStart + 1, at))) continue;
    return true;
  }
  return false;
}

// The catch block that would swallow a P2025, or null when the write is not in
// a try or its catch propagates. A failure is swallowed two ways here: a catch
// clause, and a `.catch()` chained onto the call itself. Both are read.
const RETHROW = /(?:\bthrow\b|\bnext\s*\(|\bPromise\s*\.\s*reject\b)/;

// A catch that does more than log is handling the failure, not swallowing it.
// Two shapes count as handling. It can call something that is not a logger -
// the refund paths alert a person - and it can set a flag that a later
// condition acts on. A catch that only logs, or that sets a flag nobody reads,
// is still a swallow: that is the shape that made a failed write look done.
const LOG_ONLY = /^(?:[\w$]+\.)*(?:logger|log|console)(?:\.[\w$]+)*\s*\(/;
const ASSIGNMENT = /^([\w$]+(?:\.[\w$]+)*)\s*(?:\+|-|\|\||&&)?=(?![=>])/;

// A branch records the failure only if it does something that is neither a log
// call nor a write to the flag itself. Three shapes that look like handling and
// are not: a log line where the record should be (`if (!ok) logger.error(...)`),
// the flag reset inside the branch that reads it (`if (!ok) { ok = true; }` -
// un-recording the failure, and the cheapest way to turn a red finding green),
// and a bare return that hands the caller the success the write did not earn.
function branchRecords(branch, flag) {
  const statements = branch
    .trim()
    .split(";")
    .map((part) => part.trim())
    .filter((part) => part.length > 0 && part !== "}");
  const reset = new RegExp(`^${flag}\\s*(?:\\+|-|\\|\\||&&)?=(?![=>])`);
  return statements.some((statement) => {
    if (LOG_ONLY.test(statement)) return false;
    if (reset.test(statement)) return false;
    if (/^return\b/.test(statement)) return false;
    return true;
  });
}

// Is the flag acted on after the catch? Only a condition counts - if, while, a
// ternary - and only when the branch it controls does something other than log.
// A plain return or a mention inside a log line is not a record of the loss.
function flagActedOn(code, from, to, flag) {
  const tail = code.slice(from, to);
  const word = new RegExp(`\\b${flag}\\b`);
  const conditions = /(?:if|while)\s*\(/g;
  let m;
  while ((m = conditions.exec(tail))) {
    const open = m.index + m[0].length - 1;
    const close = matching(tail, open, "(", ")");
    if (close < 0) continue;
    if (!word.test(tail.slice(open + 1, close))) continue;
    let at = close + 1;
    while (at < tail.length && /\s/.test(tail[at])) at++;
    let branch;
    if (tail[at] === "{") {
      const end = matching(tail, at, "{", "}");
      branch = end < 0 ? "" : tail.slice(at + 1, end);
    } else {
      const end = tail.indexOf(";", at);
      branch = tail.slice(at, end < 0 ? undefined : end);
    }
    if (branchRecords(branch, flag)) return true;
  }
  // A ternary whose condition reads the flag: `status: failed === 0 ? "Success"
  // : "Failed"` records the failure in the row it writes. Judge the statement
  // the ternary sits in, so a ternary inside a log line stays a log line.
  const questions = /\?(?![.?])/g;
  while ((m = questions.exec(tail))) {
    const before = tail.slice(0, m.index);
    const start = Math.max(
      before.lastIndexOf(";"),
      before.lastIndexOf("{"),
      before.lastIndexOf("}"),
      before.lastIndexOf(",")
    );
    const condition = before.slice(start + 1);
    if (!word.test(condition)) continue;
    const end = tail.indexOf(";", m.index);
    const statement = tail.slice(start + 1, end < 0 ? undefined : end);
    if (!LOG_ONLY.test(statement.trim()) && !/^return\b/.test(statement.trim())) return true;
  }
  return false;
}

// True when the catch swallows: it logs and/or sets flags, and no condition
// after it acts on those flags. A flag that only a logger reads, or that is
// read outside this function, is not the failure being recorded.
function catchSwallows(body, code, afterOffset, scopeEnd) {
  // `.catch((e) => logger.error(e))` is an arrow, not a statement list: judge
  // what the arrow returns.
  const inner = body
    .replace(/^\s*(?:async\s*)?\([^)]*\)\s*=>\s*/, "")
    .replace(/^\s*[\w$]+\s*=>\s*/, "");
  const statements = inner
    .split(";")
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
  const flags = [];
  for (const statement of statements) {
    if (LOG_ONLY.test(statement)) continue;
    const assignment = statement.match(ASSIGNMENT);
    if (assignment) {
      flags.push(assignment[1].split(".")[0]);
      continue;
    }
    // Anything else - a call that is not a logger, a return, a rethrow the
    // pattern above already caught - is the failure being handled.
    return false;
  }
  if (flags.length === 0) return true;
  return !flags.some((flag) => flagActedOn(code, afterOffset, scopeEnd, flag));
}

function swallowingCatch(masked, code, lines, index, offset, callClose, scopeEnd) {
  // `.catch(logger.error)` after the call is a catch clause written shorter.
  if (typeof callClose === "number" && callClose > offset) {
    let after = callClose + 1;
    while (after < masked.length && /\s/.test(masked[after])) after++;
    if (masked.startsWith(".catch", after)) {
      const open = masked.indexOf("(", after);
      const end = open < 0 ? -1 : matching(masked, open, "(", ")");
      if (end > open) {
        const body = code.slice(open + 1, end);
        if (!RETHROW.test(body) && catchSwallows(body, code, end + 1, scopeEnd)) {
          return normalise(body).slice(0, 140);
        }
      }
    }
  }

  const indent = lines[index].match(/^\s*/)[0].length;
  let tryLine = -1;
  for (let i = index - 1; i >= 0; i--) {
    const m = lines[i].match(/^(\s*)try\s*\{\s*$/);
    if (m) {
      if (m[1].length < indent) {
        tryLine = i;
        break;
      }
      continue;
    }
    const declaration = lines[i].match(/^\s*(?:export\s+)?(?:async\s+)?(?:function|const|let|var)\b/);
    if (declaration && lines[i].match(/^\s*/)[0].length < indent) break;
  }
  if (tryLine < 0) return null;

  const open = masked.indexOf("{", lineOffset(lines, tryLine));
  if (open < 0) return null;
  const close = matching(masked, open, "{", "}");
  if (close < 0) return null;
  // The write has to be inside the try, not after it: a write below the catch
  // is not the one that catch would swallow.
  if (offset > close) return null;
  const rest = masked.slice(close + 1);
  const catchMatch = rest.match(/^\s*catch\s*(?:\([^)]*\))?\s*\{/);
  if (!catchMatch) return null;
  const catchOpen = close + 1 + catchMatch[0].length - 1;
  const catchClose = matching(masked, catchOpen, "{", "}");
  if (catchClose < 0) return null;
  const body = code.slice(catchOpen + 1, catchClose);
  if (RETHROW.test(body)) return null;
  if (!catchSwallows(body, code, catchClose + 1, scopeEnd)) return null;
  return normalise(body).slice(0, 140);
}

// ---------------------------------------------------------------------------
// The scan
// ---------------------------------------------------------------------------

// Every call site this reader can see: client.model.method, client["model"]
// .method, a destructured model, a method pulled off a model. The client may be
// reached through a dotted path (deps.prisma, input.tx) as long as the segment
// before the model is a name this file knows.
const DOTTED = /((?:[\w$]+\s*\.\s*)*[\w$]+)\s*\.\s*(updateMany|deleteMany|update|delete)\s*\(/g;
// The bracket's string is blanked in the masked copy, so the model name is read
// back from the real text at the same offset.
const BRACKETED =
  /((?:[\w$]+\s*\.\s*)*[\w$]+)\s*\[\s*["'][^"']*["']\s*\]\s*\.\s*(updateMany|deleteMany|update|delete)\s*\(/g;
const BRACKET_NAME = /\[\s*["']([\w$]+)["']\s*\]/;
// A bracket that is not a string names no model at the call site. It matched
// neither pattern above, so the write was not unreadable and not counted - it
// was invisible. It is reported as a write this reader cannot read instead.
const COMPUTED_BRACKET =
  /((?:[\w$]+\s*\.\s*)*[\w$]+)\s*(\[[^\]]*\])\s*\.\s*(updateMany|deleteMany|update|delete)\s*\(/g;
const STRING_BRACKET = /^\[\s*["'][^"']*["']\s*\]$/;

function callSites(masked, code, aliases) {
  const sites = [];
  const seen = new Set();
  const add = (index, model, method, full) => {
    if (!model) return;
    const key = `${index}:${method}`;
    if (seen.has(key)) return;
    seen.add(key);
    sites.push({ index, model, method, full });
  };
  const resolve = (segments) => {
    if (segments.length === 1) return aliases.models.get(segments[0]) || null;
    const model = segments[segments.length - 1];
    const client = segments[segments.length - 2];
    return aliases.clients.has(client) ? model : null;
  };

  let m;
  COMPUTED_BRACKET.lastIndex = 0;
  while ((m = COMPUTED_BRACKET.exec(masked))) {
    if (STRING_BRACKET.test(m[2])) continue;
    const segments = m[1].split(".").map((s) => s.trim());
    // Same scope rule as every other site: the segment before the model has to be
    // a client this file knows. A computed key on anything else is not a Prisma
    // write and stays out of scope.
    if (!aliases.clients.has(segments[segments.length - 1])) continue;
    const key = `${m.index}:${m[3]}`;
    if (seen.has(key)) continue;
    seen.add(key);
    sites.push({ index: m.index, model: null, method: m[3], full: m[0], unreadableModel: true });
  }
  BRACKETED.lastIndex = 0;
  while ((m = BRACKETED.exec(masked))) {
    const name = BRACKET_NAME.exec(code.slice(m.index, m.index + m[0].length));
    if (!name) continue;
    add(m.index, resolve(m[1].split(".").map((s) => s.trim()).concat(name[1])), m[2], m[0]);
  }
  DOTTED.lastIndex = 0;
  while ((m = DOTTED.exec(masked))) {
    add(m.index, resolve(m[1].split(".").map((s) => s.trim())), m[2], m[0]);
  }
  for (const [name, alias] of aliases.methods) {
    const re = new RegExp("(^|[^\\w$.])" + name + "\\s*\\(", "g");
    while ((m = re.exec(masked))) {
      const at = m.index + m[1].length;
      add(at, alias.model, alias.method, masked.slice(at, m.index + m[0].length));
    }
  }
  return sites.sort((a, b) => a.index - b.index);
}

// ---------------------------------------------------------------------------
// The claim hash
//
// fnHash covers the enclosing function body and nothing else - code.slice(scope.start,
// scope.end) - and a helper the where is built from lives outside that slice. Dropping an arm
// from one, adding one, or making it return null therefore leaves fnHash byte-identical and the
// entry green, which is the blind spot this closes rather than a hypothetical: it was measured.
//
// claimHash is over the reading the claim actually rests on: the entry's reason, and the resolved
// text of every helper the statement calls. The reason is in it because a hash that skipped the
// reason would let an entry's justification be rewritten under a stable hash - the same failure
// one level up. A change in either moves it.
//
// An entry whose reading cannot be resolved gets no claimHash at all, rather than a hash of a
// marker: a marker would let an unreadable entry look settled. Those entries are printed as their
// own outcome on every run, and the set that was already unreadable when this landed is listed
// here so that the population can only shrink - one that appears later fails the run even without
// --strict.
// Empty on purpose. No entry in the list was unreadable when the claim hash landed, so the ratchet
// starts at zero and the first entry that stops resolving is a failure rather than the first
// grandfather. Adding a key here is how the hole would widen, so it is a decision, not a default.
const UNREADABLE_AT_LANDING = new Set([]);

// The names a statement calls, read from the statement with its string contents blanked: a helper
// named inside a message (`note: "call guardFor() here"`) is not a call, and hashing it would pin
// the entry to a helper the write never touches. A nested call (`idOnly(other(guardFor()))`) still
// counts, because it is one - the reading rests on it.
const calledHelpers = (statement, helpers) => {
  const names = new Set();
  for (const match of blankStrings(String(statement)).matchAll(/([\w$]+)\s*\(/g)) {
    if (helpers.has(match[1])) names.add(match[1]);
  }
  return [...names].sort();
};

/** The resolved text of the helpers a statement calls, and the names that would not resolve. */
const resolvedReading = (statement, helpers) => {
  const parts = [];
  const missing = [];
  for (const name of calledHelpers(statement, helpers)) {
    const body = helperBody(name, helpers);
    if (body === null) missing.push(name);
    else parts.push(`${name}=${normalise(body)}`);
  }
  return { text: parts.join("\n"), missing };
};

const claimHashOf = (reason, resolved) =>
  crypto
    .createHash("sha256")
    .update(normalise(`${reason}\u0000${resolved}`))
    .digest("hex")
    .slice(0, 16);

function scanFile(relative, source, findings, helpers = new Map(), state = []) {
  const firstNewFinding = findings.length;
  const code = stripComments(source);
  const masked = blankStrings(code);
  // The read decision looks at code, so it gets the mask that keeps `${...}`.
  const readable = blankStringsKeepingExpressions(code);
  const lines = masked.split("\n");
  const lineOf = lineIndex(code);
  const aliasGaps = [];
  const aliases = collectAliases(masked, aliasGaps);
  scanStateFile(relative, code, masked, lines, lineOf, state, aliases.clients);
  // An alias declared through a computed bracket names no model, so nothing
  // called through it can be read. Reported where the model is lost.
  const codeLines = code.split("\n");
  for (const gap of aliasGaps) {
    const line = lineOf(gap.at);
    const scope = enclosingFunction(masked, lines, line - 1, gap.at);
    findings.push({
      rule: PLURAL.has(gap.method) ? "A" : "B",
      file: relative,
      line,
      fn: scope.name,
      fnHash: crypto
        .createHash("sha256")
        .update(normalise(code.slice(scope.start, scope.end)))
        .digest("hex")
        .slice(0, 16),
      fnSpan: `${lineOf(scope.start)}-${lineOf(scope.end)}`,
      fnFirstLine: (codeLines[lineOf(scope.start) - 1] || "").trim(),
      model: "(computed)",
      method: gap.method,
      statement: normalise(codeLines[line - 1] || ""),
      unreadable: "the model is computed here, so this write cannot be read",
    });
  }

  for (const site of callSites(readable, code, aliases)) {
    const { index: at, model, method, full } = site;
    // A call inside `${...}` has no structure in the structural mask: its parens
    // and braces are blanked there. That site is read against the mask that found
    // it, and every other site is read exactly as before.
    const view = readable[at] === masked[at] ? masked : readable;
    const open = at + full.length - 1;
    const close = matching(view, open, "(", ")");
    if (close < 0) continue;

    const line = lineOf(at);
    const index = line - 1;
    const scope = enclosingFunction(view, lines, index, at);
    const statement = normalise(code.slice(at, close + 1));
    // What an allow entry is really about is the function, not the one line: the
    // reason it gives is a claim about the behaviour around the write, and the
    // statement text cannot see that behaviour change. The hash is taken over
    // the body with comments stripped, whitespace normalised and string contents
    // kept, so editing a comment does not make an entry stale while adding a step
    // above the write does. Only comments are excluded: a message is a string and
    // counts, so editing one does make its entry stale. String contents stay in
    // because a guard value is the likeliest thing to change in a money-adjacent
    // where and it sits in the read,
    // not in the statement: with the contents blanked, role: "admin" could become
    // "seller" and the entry kept matching.
    const fnHash = crypto
      .createHash("sha256")
      .update(normalise(code.slice(scope.start, scope.end)))
      .digest("hex")
      .slice(0, 16);
    const fnSpan = `${lineOf(scope.start)}-${lineOf(scope.end)}`;
    const fnFirstLine = (code.split("\n")[lineOf(scope.start) - 1] || "").trim();

    // A write whose model is a computed bracket cannot be tied to a table, so
    // nothing about it can be read. It is reported, in the same voice as every
    // other unreadable: the alternative is a write that no rule ever saw.
    if (site.unreadableModel) {
      findings.push({
        rule: PLURAL.has(method) ? "A" : "B",
        file: relative,
        line,
        fn: scope.name,
        fnHash,
        fnSpan,
        fnFirstLine,
        model: "(computed)",
        method,
        statement,
        unreadable: "the model is computed here, so this write cannot be read",
      });
      continue;
    }

    // The call's argument has to be an object literal before its where and data
    // can be read. When it is not, say so rather than skipping it.
    let arg = open + 1;
    while (arg < view.length && /\s/.test(view[arg])) arg++;
    if (view[arg] !== "{") {
      findings.push({
        rule: PLURAL.has(method) ? "A" : "B",
        file: relative,
        line,
        fn: scope.name,
        fnHash,
        fnSpan,
        fnFirstLine,
        model,
        method,
        statement,
        unreadable: "the call's argument is not an object literal",
      });
      continue;
    }

    const entries = objectEntries(view, code, arg);
    const whereEntry = entries.find((entry) => entry.key === "where");
    const dataEntry = entries.find((entry) => entry.key === "data");

    const where = !whereEntry
      ? { readable: true, guarded: false, unconditional: true }
      : readShape(view, code, whereEntry.valueAt, "where", helpers);

    const data = !dataEntry
      ? { readable: true, state: false }
      : readShape(view, code, dataEntry.valueAt, "data", helpers);

    // Rule A is in scope when the write sits under a guard in `where` or records
    // state; rule B only when the guard is in `where`. See the header.
    if (PLURAL.has(method)) {
      if (!where.guarded && !data.state) continue;
    } else if (!where.guarded) {
      continue;
    }

    // The variable the result lands in. It is not always the nearest text: a
    // ternary (`const r = cond ? { count: 0 } : await prisma.x.updateMany(...)`)
    // declares it before the branch. Take the last declaration in the statement,
    // and only when no `;` separates it from the call.
    const before = code.slice(Math.max(0, at - 500), at);
    let declared = null;
    const declaration = /(?:const|let|var)\s+([\w$]+)\s*=/g;
    let decl;
    while ((decl = declaration.exec(before))) declared = decl;
    const gap = declared ? before.slice(declared.index) : "";
    const assigned = declared && !gap.includes(";") && !gap.includes("=>") ? [null, declared[1]] : null;
    const destructured = /(?:const|let|var)\s*\{[^}]*\bcount\b[^}]*\}\s*=\s*(?:await\s+)?$/.test(before);
    // The same result kept through an array destructure:
    //   const [, , restoredProducts, stillHidden] = await prisma.$transaction([...])
    // The name holding this write's result is the one at the write's own position
    // in the array literal. Comments between the elements are stripped first,
    // because a comment there would otherwise be read as an element's text.
    let arrayName = null;
    {
      // A comment block can sit between the array's `[` and this write, so this
      // window is wider than the declaration window above.
      const bare = code.slice(Math.max(0, at - 4000), at).replace(/\/\/[^\n]*/g, "");
      const open = /(?:const|let|var)\s*\[([^\]]*)\]\s*=\s*(?:await\s+)?[\w$.]+\s*\(\s*\[/g;
      let m;
      let last = null;
      while ((m = open.exec(bare))) last = m;
      if (last) {
        const after = bare.slice(last.index + last[0].length);
        let depth = 0;
        let position = 0;
        for (const c of after) {
          if (c === "(" || c === "[" || c === "{") depth++;
          else if (c === ")" || c === "]" || c === "}") depth--;
          else if (c === "," && depth === 0) position++;
        }
        const names = last[1].split(",").map((n) => n.trim());
        const name = names[position];
        if (name && /^[\w$]+$/.test(name)) arrayName = name;
      }
    }
    const unreadable =
      (where.readable ? "" : "the where clause is not an object literal, a variable, or a helper this reader can follow") ||
      (data.readable
        ? ""
        : data.spread
          ? "the data comes from a helper whose returned object spreads something this reader cannot see"
          : "the data is not an object literal, a variable, a helper call, or a ternary of those") ||
      null;

    if (PLURAL.has(method)) {
      const varName = assigned ? assigned[1] : null;
      // The array form reuses the object form's read test on the name at this
      // write's position, so the two cannot drift apart.
      if (arrayName && readsCount(readable, close + 1, scope.end, arrayName, false)) continue;
      if (readsCount(readable, close + 1, scope.end, varName, destructured)) continue;
      if (!varName && !arrayName && !destructured && returnedCountRead(view, readable, lines, at, close)) continue;
      findings.push({
        rule: "A",
        file: relative,
        line,
        fn: scope.name,
        fnHash,
        fnSpan,
        fnFirstLine,
        model,
        method,
        statement,
        unreadable,
      });
    } else if (SINGULAR.has(method)) {
      const caught = swallowingCatch(masked, code, lines, index, at, close, scope.end);
      if (!caught) continue;
      findings.push({
        rule: "B",
        file: relative,
        line,
        fn: scope.name,
        fnHash,
        fnSpan,
        fnFirstLine,
        model,
        method,
        statement,
        caught,
        unreadable,
      });
    }
  }

  // What the claim rests on, recorded with the finding: the resolved helper text, and whether
  // anything the statement calls could not be resolved. The check below hashes it with the entry's
  // reason; the writer stores the result beside fnHash.
  for (let k = firstNewFinding; k < findings.length; k++) {
    const reading = resolvedReading(findings[k].statement, helpers);
    findings[k].resolvedReading = reading.text;
    findings[k].unreadableHelpers = reading.missing;
  }
}

function collect(rootDir, roots) {
  const files = [];
  const walk = (dir) => {
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name === "node_modules" || entry.name === "dist" || entry.name === ".next") continue;
        walk(full);
      } else if (entry.name.endsWith(".ts") && !entry.name.endsWith(".d.ts")) {
        files.push(full);
      }
    }
  };
  for (const root of roots) walk(path.resolve(rootDir, root));
  return files;
}


// ---------------------------------------------------------------------------
// Rule C: a state transition writes what the value implies
//
// A declared (model, field, value) carries fields that value cannot be read
// without: an order whose refundStatus says "refunded" but whose refundNote
// still explains a manual refund is two answers in one row. This is the same
// instrument as A and B pointed at a state transition instead of a count, and
// it is advisory only: it never changes the exit code.
//
// The table is data, and it is keyed on model AND field on purpose. A field
// name alone is not a vocabulary: order_cases.refundStatus means something
// else, and a name grep would report half the repo for using the same word.
//
// What it cannot do:
//  - prove the write reached the database; a failed write leaves no row to read
//  - see a state left stale by a write that never happened at all
//  - see ordering between two writes in one function
//  - read a value computed beyond recognition. Those are reported as
//    unprovable with a count, never skipped: the unprovable count is the health
//    of this rule, and it has to be watched before the rule is enforced.
const STATE_TRANSITIONS = [
  {
    model: "orders",
    field: "refundStatus",
    value: "refunded",
    implies: [
      { field: "refundOwedMinor", must: "null" },
      { field: "refundNote", must: "null" },
      { field: "refundedMinor", must: "set" },
    ],
  },
  {
    model: "orders",
    field: "refundStatus",
    value: "manual",
    implies: [
      { field: "refundOwedMinor", must: "set" },
      { field: "refundNote", must: "set" },
    ],
  },
];

// create counts: a row born in a state has to be born with what the state says.
const STATE_METHODS = new Set(["create", "createMany", "update", "updateMany", "upsert"]);
const STATE_CALL =
  /((?:[\w$]+\s*\.\s*)*[\w$]+)\s*(?:(\[[^\]]*\])\s*)?\.\s*(createMany|create|updateMany|update|upsert)\s*\(/g;

const lastSegment = (prefix) => {
  const parts = prefix.split(".").map((part) => part.trim()).filter(Boolean);
  return parts.length ? parts[parts.length - 1] : "";
};

function stateDataObjects(masked, code, open) {
  // The data object of a create/update, and both halves of an upsert.
  let arg = open + 1;
  while (arg < masked.length && /\s/.test(masked[arg])) arg++;
  if (masked[arg] !== "{") return [];
  const entries = objectEntries(masked, code, arg);
  const out = [];
  for (const entry of entries) {
    if (entry.key === "data" && entry.valueAt >= 0 && masked[entry.valueAt] === "{") {
      out.push(entry.valueAt);
    }
    if (entry.key === "create" || entry.key === "update") {
      if (entry.valueAt >= 0 && masked[entry.valueAt] === "{") {
        const nested = objectEntries(masked, code, entry.valueAt);
        const data = nested.find((item) => item.key === "data");
        if (data && data.valueAt >= 0 && masked[data.valueAt] === "{") out.push(data.valueAt);
      }
    }
  }
  return out;
}


// Other writes in this function that set the field the finding says is missing.
// Same model, same enclosing function, any method: this is how a state transition
// written as a pair looks to a reader that sees one write at a time.
function supplierLines(masked, code, lineOf, scope, model, at, field) {
  const lines = [];
  const scopeText = masked.slice(scope.start, scope.end);
  for (const other of callSitesRaw(scopeText)) {
    if (!STATE_METHODS.has(other.method)) continue;
    if (other.model !== model) continue;
    const otherAt = other.at + scope.start;
    if (otherAt === at) continue;
    for (const dataAt of stateDataObjects(masked, code, other.open + scope.start)) {
      const entries = objectEntries(masked, code, dataAt);
      if (entries.some((entry) => entry.key === field)) {
        const line = lineOf(otherAt);
        if (!lines.includes(line)) lines.push(line);
      }
    }
  }
  return lines;
}

function scanStateFile(relative, code, masked, lines, lineOf, state, clients) {
  for (const site of callSitesRaw(masked, clients)) {
    const { at, model, method } = site;
    if (!STATE_METHODS.has(method)) continue;
    if (site.unreadableModel) {
      const close = matching(masked, site.open, "(", ")");
      state.push({
        file: relative,
        line: lineOf(at),
        fn: enclosingFunction(masked, lines, lineOf(at) - 1, at).name,
        model: null,
        method,
        statement: normalise(code.slice(at, close < 0 ? masked.length : close + 1)),
        unprovable: "the model is computed here, so this write cannot be read",
      });
      continue;
    }
    const transition = STATE_TRANSITIONS.filter((item) => item.model === model);
    if (transition.length === 0) continue;

    const open = site.open;
    const close = matching(masked, open, "(", ")");
    if (close < 0) continue;
    const scope = enclosingFunction(masked, lines, lineOf(at) - 1, at);
    const fn = scope.name;
    const statement = normalise(code.slice(at, close + 1));

    const seenHere = new Set();
    for (const dataAt of stateDataObjects(masked, code, open)) {
      const entries = objectEntries(masked, code, dataAt);
      for (const declared of transition) {
        const valueEntry = entries.find((entry) => entry.key === declared.field);
        if (!valueEntry) continue;
        // The value is part of the key: two transitions can share a field, and a key
        // of the field alone let the first one processed retire the second unread
        // (row 1296, the "manual" transition).
        const seenKey = `${at}:${dataAt}:${declared.field}:${declared.value}`;
        if (seenHere.has(seenKey)) continue;
        seenHere.add(seenKey);
        const raw = (valueEntry.value || "").trim();
        // "computed here" is a fact about the field, not about a transition value, so
        // it is reported once per field however many values the field can take.
        const unreadableKey = `${at}:${dataAt}:${declared.field}`;
        // Both quote classes, because the value is the same value either way: a
        // single-quoted "refunded" used to fall through as unreadable, which took the
        // whole write out of the pairing check by punctuation alone (row 1296).
        const literal = raw.match(/^(?:"([^"]*)"|'([^']*)')$/);
        if (!literal) {
          if (seenHere.has(unreadableKey)) continue;
          seenHere.add(unreadableKey);
          state.push({
            file: relative,
            line: lineOf(at),
            fn,
            model,
            method,
            statement,
            unprovable: `${declared.field} is computed here, so the fields ${declared.field} implies cannot be checked`,
          });
          continue;
        }
        if ((literal[1] ?? literal[2]) !== declared.value) continue;
        const missing = [];
        for (const implied of declared.implies) {
          const set = entries.find((entry) => entry.key === implied.field);
          if (!set) {
            missing.push(`${implied.field} ${implied.must === "null" ? "null" : "set"}`);
            continue;
          }
          const value = (set.value || "").trim();
          if (implied.must === "null" && value !== "null") missing.push(`${implied.field} null`);
          if (implied.must === "set" && (value === "null" || value === "undefined" || value === "")) {
            missing.push(`${implied.field} set`);
          }
        }
        if (missing.length === 0) continue;
        // A state transition is often a pair: the amount is recorded by one
        // write and the status closed by another, in the same transaction. Before
        // reporting the second half as a missing field, look for a write in this
        // same function that supplies it. When one is found the pair is named;
        // when none is, the finding says so rather than claiming the field is
        // absent, because a helper called here can supply it and this reader does
        // not follow a helper into its body.
        const suppliers = missing.map((field) => ({
          field: field.split(" ")[0],
          at: supplierLines(masked, code, lineOf, scope, model, at, field.split(" ")[0]),
        }));
        const named = suppliers.filter((item) => item.at.length > 0);
        state.push({
          file: relative,
          line: lineOf(at),
          fn,
          model,
          method,
          statement,
          missing: `writes ${model}.${declared.field} "${declared.value}" without ${missing.join(", ")}`,
          supplied: named.map((item) => `${item.field} at ${item.at.join(", ")}`).join("; "),
          needsPairCheck: suppliers.length > 0,
        });
      }
    }
  }
}

// Every call site whose model this file can name, whatever the method.
function callSitesRaw(masked, clients = null) {
  const sites = [];
  const seen = new Set();
  let m;
  STATE_CALL.lastIndex = 0;
  while ((m = STATE_CALL.exec(masked))) {
    const open = m.index + m[0].length - 1;
    if (seen.has(open)) continue;
    seen.add(open);
    // A bracket that is not a string names no model. It used to fail this
    // pattern entirely, so a state write through it was not unreadable and not
    // counted - it was invisible. It is reported as a write this reader cannot
    // read, under the same client gate as every other site.
    if (m[2] && !STRING_BRACKET.test(m[2])) {
      const segments = m[1].split(".").map((part) => part.trim()).filter(Boolean);
      if (!clients || !clients.has(segments[segments.length - 1])) continue;
      sites.push({ at: m.index, open, model: null, method: m[3], full: m[0], unreadableModel: true });
      continue;
    }
    const bracket = m[0].match(/\[\s*["']([\w$]+)["']\s*\]/);
    sites.push({
      at: m.index,
      open,
      model: bracket ? bracket[1] : lastSegment(m[1]),
      method: m[3],
      full: m[0],
    });
  }
  return sites;
}

function scan({ rootDir = process.cwd(), roots = defaultRoots(), allow = ALLOW } = {}) {
  const findings = [];
  const sources = collect(rootDir, roots).map((file) => ({
    relative: path.relative(rootDir, file).split(path.sep).join("/"),
    source: fs.readFileSync(file, "utf8"),
  }));
  // One pass over the tree first: a where or a data side can be a helper call,
  // and the helper is usually defined in another file.
  const helpers = collectHelpers(sources);
  const state = [];
  for (const { relative, source } of sources) scanFile(relative, source, findings, helpers, state);

  const problems = [];
  const used = new Map();
  const unreadableEntries = [];
  const ownList = allow === ALLOW;
  for (const finding of findings) {
    const matches = allow.filter(
      (entry) =>
        entry.rule === finding.rule &&
        entry.file === finding.file &&
        entry.fn === finding.fn &&
        entry.stmt === finding.statement
    );
    if (matches.length > 1) {
      problems.push(`two entries cover ${finding.file}:${finding.line} in ${finding.fn}`);
    }
    finding.allow = matches[0] || null;
    if (finding.allow) used.set(finding.allow, (used.get(finding.allow) || 0) + 1);
    // An entry that carries a function hash is held to the function it was
    // written about. The statement key cannot notice a step added above the
    // write; this can, and it says what to do about it rather than only that
    // something moved.
    if (finding.allow && finding.allow.fnHash && finding.allow.fnHash !== finding.fnHash) {
      problems.push(
        `stale entry: ${finding.file} in ${finding.fn} - the function changed since this reason was written. Read the reason again (${finding.file}:${finding.fnSpan}), then regenerate with --write-fn-hashes`
      );
    }
    // The claim hash: four states, named rather than counted.
    //
    //   resolvable and matching      nothing to say
    //   resolvable and moved         the reading under the claim changed (a helper it calls, or
    //                                the reason itself) - read the entry again, then regenerate
    //   unreadable and grandfathered counted and printed, not a failure: it was unreadable when
    //                                this landed, and the population may only shrink
    //   unreadable and new           a failure even without --strict: the hole is widening
    if (finding.allow) {
      const entry = finding.allow;
      const key = `${entry.file}::${entry.fn}`;
      if (finding.unreadableHelpers.length > 0) {
        const names = finding.unreadableHelpers.join(", ");
        // One exit, said the same way by both refusals: resolve the helper, or withdraw the entry.
        // Clearing the hash is not an exit - the entry was readable when the claim hash landed, so
        // it is not grandfathered, and the next run refuses it for being unreadable instead. A gate
        // that tells you to do something it then refuses is worse than one with no advice.
        if (entry.claimHash) {
          problems.push(
            `claim hash on an unreadable entry: ${entry.file} in ${entry.fn} - the reading no longer resolves (${names}), so the stored hash is about something this run could not read. Resolve the helper or withdraw the entry: clearing the hash does not clear this, because an entry that was readable when the claim hash landed is not grandfathered`
          );
        } else if (!UNREADABLE_AT_LANDING.has(key)) {
          problems.push(
            `unreadable entry: ${entry.file} in ${entry.fn} - ${names} no longer resolves, and this entry was readable when the claim hash landed. Resolve the helper or withdraw the entry; the grandfather list only shrinks, and clearing the hash is not one of the ways out`
          );
        } else {
          unreadableEntries.push(`${entry.file} in ${entry.fn} (${names})`);
        }
      } else {
        const expected = claimHashOf(entry.reason || "", finding.resolvedReading);
        // Only the repo's own list is held to carrying one, the same rule fnHash follows: a fixture
        // entry is about the statement key, and requiring a hash there would make every fixture case
        // about this one instead.
        if (!entry.claimHash) {
          if (ownList) {
            problems.push(
              `entry without a claim hash: ${entry.file} in ${entry.fn} - regenerate with --write-fn-hashes, then read the entry it prints`
            );
          }
        } else if (entry.claimHash !== expected) {
          problems.push(
            `claim moved: ${entry.file} in ${entry.fn} - the reading under this claim changed since it was written, in the reason or in a helper the write calls. Read it again (${finding.file}:${finding.fnSpan}), then regenerate with --write-fn-hashes`
          );
        }
      }
    }
  }
  // The repo's own list is held to the hash, and it is the list that is checked:
  // a fixture entry without one is fine, an entry in ALLOW without one is back to
  // the statement-only key that let the payment.ts reason go stale.
  for (const entry of allow) {
    const count = used.get(entry) || 0;
    if (ownList && !entry.fnHash) {
      problems.push(
        `entry without a function hash: ${entry.file} in ${entry.fn} - regenerate with --write-fn-hashes, then read the reason it prints`
      );
    }
    if (count === 0) {
      problems.push(
        `dead entry: ${entry.file} in ${entry.fn} matches no finding - the write is gone, or was never there`
      );
    } else if (count > 1) {
      problems.push(
        `ambiguous entry: ${entry.file} in ${entry.fn} matches ${count} findings - one of them is covered unread`
      );
    }
    if (!entry.reason || !entry.reason.trim()) {
      problems.push(`entry without a reason: ${entry.file} in ${entry.fn}`);
    }
  }

  const counts = {};
  for (const rule of ["A", "B"]) {
    const set = findings.filter((finding) => finding.rule === rule);
    const unlisted = set.filter((finding) => !finding.allow);
    counts[rule] = { found: set.length, allowed: set.length - unlisted.length, unlisted: unlisted.length };
  }
  counts.C = {
    found: state.length,
    missing: state.filter((item) => item.missing).length,
    unprovable: state.filter((item) => item.unprovable).length,
  };
  return { findings, problems, counts, allow, state, unreadableEntries };
}

// The entry a person would write for this finding, given the sentence that says why the
// write is safe. It is one function so the printed entry and the gate cannot disagree: the
// claimHash here is the same call the check makes when it reads an entry back.
function entryFor(finding, reason) {
  return {
    rule: finding.rule,
    file: finding.file,
    fn: finding.fn,
    stmt: finding.statement,
    reason,
    fnHash: finding.fnHash,
    claimHash: claimHashOf(reason, finding.resolvedReading),
  };
}

// A gate that refuses has to be satisfiable from its own output. The statement is the entry's
// key, fnHash is already known, and claimHash needs the reason - so this asks for the reason
// rather than printing an entry with a hash of nothing in it.
function printEntries(reason) {
  const result = scan();
  const unlisted = result.findings.filter((finding) => !finding.allow);
  if (unlisted.length === 0) {
    console.log(
      "no unlisted findings: every write in this tree is either guarded or allow-listed, so there is no entry to write."
    );
    return 0;
  }
  console.log(`${unlisted.length} unlisted finding(s), each with the entry it would take. Paste the entry into ALLOW, then run --write-fn-hashes so the pair is regenerated and printed for a reader.`);
  for (const finding of unlisted) {
    const entry = entryFor(finding, reason);
    console.log(`\n  // ${finding.file}:${finding.line}  ${finding.model}.${finding.method}  (${finding.fn})`);
    console.log("  {");
    for (const key of ["rule", "file", "fn", "stmt", "reason", "fnHash", "claimHash"]) {
      console.log(`    ${key}: ${JSON.stringify(entry[key])},`);
    }
    console.log("  },");
  }
  return 0;
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

// A reason that calls a miss safe is the shape that hid the payment.ts entry:
// "A miss leaves the old window, which is the safe direction" was true of the
// write and false of the function around it, and nothing read the sentence. Not
// every one of these is wrong - the sweepAbandonedOrders entry says the same
// thing and holds up - so this is not a failure. It is a place where the run
// prints the reason next to the function it excuses, so the next reader checks
// the sentence against the code instead of taking it as context.
const HIGH_BAR =
  /(safe direction|safe to ignore|safe either way|harmless|cannot matter|does not matter|changes nothing|no-op|nothing follows|nothing money-bearing|already the truth)/i;

function holdsAHigherBar(reason) {
  return HIGH_BAR.test(String(reason || ""));
}

function report(result, { strict = false, json = false } = {}) {
  const unlistedAll = result.findings.filter((finding) => !finding.allow).length;
  if (json) {
    console.log(
      JSON.stringify(
        {
          counts: result.counts,
          problems: result.problems,
          findings: result.findings.map((finding) => ({
            rule: finding.rule,
            file: finding.file,
            line: finding.line,
            fn: finding.fn,
            model: finding.model,
            method: finding.method,
            allowed: Boolean(finding.allow),
            reason: finding.allow ? finding.allow.reason : null,
            unreadable: finding.unreadable || null,
            caught: finding.caught || null,
            statement: finding.statement,
            fnHash: finding.fnHash,
            reading: finding.resolvedReading || null,
          })),
          state: result.state.map((item) => ({
            file: item.file,
            line: item.line,
            fn: item.fn,
            model: item.model,
            method: item.method,
            missing: item.missing || null,
            unprovable: item.unprovable || null,
            statement: item.statement,
          })),
        },
        null,
        2
      )
    );
    return result.problems.length > 0 || (strict && unlistedAll > 0) ? 1 : 0;
  }

  for (const rule of ["A", "B"]) {
    const set = result.findings.filter((finding) => finding.rule === rule);
    const unlisted = set.filter((finding) => !finding.allow);
    console.log(
      `\nrule ${rule}: ${set.length} found, ${set.length - unlisted.length} allow-listed, ${unlisted.length} unlisted`
    );
    for (const finding of unlisted) {
      console.log(
        `  UNLISTED ${finding.file}:${finding.line}  ${finding.model}.${finding.method}  (${finding.fn})`
      );
      // The entry's key is this statement, so it is printed in full and under the name the
      // entry uses: a slice is an entry nobody can write. The hashes follow it for the same
      // reason - fnHash is known here, and claimHash is a hash of the reason, which is what
      // `--entry --reason` asks for rather than printing a placeholder that would red the gate
      // on its next run saying the claim moved.
      console.log(`      stmt: ${finding.statement}`);
      console.log(`      fnHash: ${finding.fnHash}`);
      console.log(`      reading: ${finding.resolvedReading}`);
      if (finding.unreadable) console.log(`      [${finding.line}] cannot read: ${finding.unreadable}`);
      if (finding.caught) console.log(`      [${finding.line}] catch: ${finding.caught}`);
    }
    for (const finding of set.filter((item) => item.allow)) {
      // The reason is printed where the decision is read, not only in the file.
      // An entry whose justification is half true is visible here, beside the
      // write it covers, and the whole statement is printed for the same reason.
      console.log(`  allowed  ${finding.file}:${finding.line}  ${finding.model}.${finding.method}  (${finding.fn})`);
      console.log(`      ${finding.statement.slice(0, 180)}`);
      // An entry that matches a statement this reader could not read is the only
      // record of what its guard is: the gate stays green while the reason is
      // the one thing standing in for a read. Say so beside the entry (row 1449).
      if (finding.unreadable) console.log(`      [${finding.line}] cannot read: ${finding.unreadable}`);
      console.log(`      reason: ${finding.allow.reason}`);
    }
  }

  // The same fact as a count, so a green run cannot hide it. It changes no exit
  // code: an allow-listed entry is still allowed.
  const allowedUnreadable = result.findings.filter((finding) => finding.allow && finding.unreadable);
  console.log(
    `\nallowed but unreadable: ${allowedUnreadable.length}${
      allowedUnreadable.length > 0
        ? " - for each, the allow-list reason is the only record of what guards the write:"
        : ""
    }`
  );
  for (const finding of allowedUnreadable) {
    console.log(`  ${finding.file}:${finding.line}  ${finding.model}.${finding.method}  (${finding.fn})`);
  }

  const higherBar = result.findings.filter((finding) => finding.allow && holdsAHigherBar(finding.allow.reason));
  if (higherBar.length > 0) {
    console.log(
      `\nreasons held to a higher bar: ${higherBar.length}. Each one calls the miss safe, so read the sentence against the function:`
    );
    for (const finding of higherBar) {
      console.log(`  ${finding.file}:${finding.fnSpan}  ${finding.fn}`);
      console.log(`      function: ${finding.fnFirstLine.slice(0, 150)}`);
      console.log(`      reason:   ${finding.allow.reason.replace(/\s+/g, " ")}`);
    }
  }

  // Rule C is advisory: it is printed and counted, never enforced.
  const state = result.state || [];
  const missing = state.filter((item) => item.missing);
  const unprovable = state.filter((item) => item.unprovable);
  console.log(
    `\nrule C (advisory): ${state.length} writers found, ${missing.length} needing the pair checked, ${unprovable.length} unprovable`
  );
  for (const item of missing) {
    console.log(`  NEEDS-PAIR ${item.file}:${item.line}  (${item.fn})  ${item.missing}`);
    console.log(`      ${item.statement.slice(0, 180)}`);
    console.log(
      item.supplied
        ? `      the same function writes ${item.supplied} - check the pair before calling this a missing field`
        : "      no other write in this function supplies it; a helper called here may - check the pair before calling this a missing field",
    );
  }
  for (const item of unprovable) {
    console.log(`  UNPROVABLE ${item.file}:${item.line}  (${item.fn})  ${item.unprovable}`);
  }

  console.log(
    `\nallow-list: ${result.allow.length} entries, ${result.problems.length === 0 ? "all matched" : "problems below"}`
  );
  // The unreadable population is printed on every run, not only when it grows: a list nobody reads
  // is how it grows. The entries that were already unreadable when the claim hash landed are the
  // only ones allowed to stay, and a new one is a problem even without --strict.
  const claimHashes = result.allow.filter((entry) => entry.claimHash).length;
  console.log(
    `claim hashes: ${claimHashes} of ${result.allow.length} entries carry one; unreadable readings: ${result.unreadableEntries.length} (grandfathered at landing: ${UNREADABLE_AT_LANDING.size})`
  );
  for (const entry of result.unreadableEntries) console.log(`  UNREADABLE ${entry}`);
  for (const problem of result.problems) console.log(`  PROBLEM ${problem}`);
  return result.problems.length > 0 || (strict && unlistedAll > 0) ? 1 : 0;
}

// Regenerating is the acknowledgement, so it has to be something a person reads
// rather than a command they type: this prints every entry whose hash it writes,
// with the reason it is asking about, and the ones that call a miss safe whether
// or not they changed. An ack that produced a diff of hashes with no reasons
// looked at is visible in the diff itself, because the reasons are not in it.
function writeFnHashes({ file = __filename } = {}) {
  const result = scan();
  const wanted = new Map();
  const readings = new Map();
  for (const finding of result.findings) {
    if (!finding.allow) continue;
    wanted.set(finding.allow, finding.fnHash);
    readings.set(finding.allow, finding);
  }
  // A scan that read nothing still walks the list, writes nothing for every
  // entry and then reports "fn hashes: 0 of 45 entries written" with exit 0 over
  // a tree it never opened. An entry with no finding is an entry whose hash this
  // run would leave exactly as it is, so the writer refuses rather than pairing
  // it: the strict run already calls that entry dead, and the writer is the one
  // that can leave it stale while printing success.
  const unmatched = result.allow.filter((entry) => !wanted.has(entry));
  if (unmatched.length > 0) {
    throw new Error(
      `the scan matched ${result.allow.length - unmatched.length} of ${result.allow.length} entries: ${unmatched.length} matched no finding, so their hashes would have been left as they are. The first is ${unmatched[0].file} in ${unmatched[0].fn}. Nothing was written.`
    );
  }
  const lines = fs.readFileSync(file, "utf8").split("\n");
  const start = lines.findIndex((line) => line.startsWith("const ALLOW = ["));
  if (start < 0) throw new Error("the allow-list is not in this file any more");
  let i = start + 1;
  let entry = 0;
  const written = [];
  while (i < lines.length && entry < result.allow.length) {
    if (lines[i] !== "  {") {
      i++;
      continue;
    }
    let end = i + 1;
    while (end < lines.length && lines[end] !== "  },") end++;
    const target = result.allow[entry];
    const hash = wanted.get(target);
    // The walk pairs the nth block in the file with the nth loaded entry, so a
    // block whose opening line is not exactly "  {" would shift every entry
    // after it and hand it another entry's hash - silently, and with the run
    // still green. The block's own file and fn are checked against the entry
    // before anything is written.
    const fileLine = lines.slice(i, end).find((line) => line.startsWith("    file: "));
    const fnLine = lines.slice(i, end).find((line) => line.startsWith("    fn: "));
    const quoted = (line, key) => JSON.parse(line.trim().slice(key.length).replace(/,$/, ""));
    const blockFile = fileLine ? quoted(fileLine, "file: ") : null;
    const blockFn = fnLine ? quoted(fnLine, "fn: ") : null;
    if (blockFile !== target.file || blockFn !== target.fn) {
      throw new Error(
        `the writer is out of step at entry ${entry + 1}: the file has ${blockFile} in ${blockFn}, the list has ${target.file} in ${target.fn}. Nothing was written.`
      );
    }
    if (hash) {
      const at = lines.findIndex((line, k) => k > i && k < end && line.startsWith("    fnHash: "));
      const next = `    fnHash: "${hash}",`;
      if (at >= 0) {
        if (lines[at] !== next) {
          lines[at] = next;
          written.push([target, "changed"]);
        }
      } else {
        lines.splice(end, 0, next);
        written.push([target, "added"]);
        end++;
      }
    }
    // The claim hash is written in the same walk and for the same reason: a generator that
    // refreshed one and left the other stale would be the trap this pair exists to close,
    // one level up. An entry whose reading does not resolve gets null rather than a hash of a
    // marker, and the checker prints it as its own outcome.
    const claim = readings.get(target);
    const claimValue =
      claim && claim.unreadableHelpers.length === 0
        ? `    claimHash: "${claimHashOf(target.reason || "", claim.resolvedReading)}",`
        : "    claimHash: null,";
    const claimAt = lines.findIndex((line, k) => k > i && k < end && line.startsWith("    claimHash:"));
    if (claimAt >= 0) {
      if (lines[claimAt] !== claimValue) {
        lines[claimAt] = claimValue;
        written.push([target, "claim changed"]);
      }
    } else {
      const afterFn = lines.findIndex((line, k) => k > i && k < end && line.startsWith("    fnHash: "));
      const insertAt = afterFn >= 0 ? afterFn + 1 : end;
      lines.splice(insertAt, 0, claimValue);
      written.push([target, "claim added"]);
      end++;
    }
    entry++;
    i = end + 1;
  }
  // The walk stops when the file or the entry list runs out, so a block whose
  // opening line is not exactly "  {" ends it early and the run then reports
  // success for entries it never visited. Every block except the last is caught
  // by the file and fn check above, because the pairing has already gone out of
  // step by the time the next block is read. The last one has nothing after it
  // to disagree with, so the count is the assertion: a writer that visited 44 of
  // 45 entries has not checked 45.
  if (entry !== result.allow.length) {
    throw new Error(
      `the writer paired ${entry} of ${result.allow.length} entries: the walk stopped before entry ${entry + 1}. Nothing was written.`
    );
  }
  fs.writeFileSync(file, lines.join("\n"));
  console.log(`fn hashes: ${written.length} of ${result.allow.length} entries written`);
  for (const [item, what] of written) {
    console.log(`  ${what.toUpperCase()} ${item.file} in ${item.fn}`);
    console.log(`      reason: ${String(item.reason).replace(/\s+/g, " ")}`);
  }
  const higherBar = result.findings.filter((finding) => finding.allow && holdsAHigherBar(finding.allow.reason));
  if (higherBar.length > 0) {
    console.log(`\nreasons held to a higher bar: ${higherBar.length} - check each against its function`);
    for (const finding of higherBar) {
      console.log(`  ${finding.file}:${finding.fnSpan}  ${finding.fn}`);
      console.log(`      reason: ${finding.allow.reason.replace(/\s+/g, " ")}`);
    }
  }
  return 0;
}

if (require.main === module) {
  const args = process.argv.slice(2);
  if (args.includes("--write-fn-hashes")) process.exit(writeFnHashes());
  if (args.includes("--entry")) {
    const at = args.indexOf("--reason");
    const reason = at >= 0 ? args[at + 1] : undefined;
    if (!reason || !String(reason).trim() || String(reason).startsWith("--")) {
      console.error(
        '--entry needs a sentence: --entry --reason "<why this write is safe>". The claim hash is a hash of that sentence, so an entry printed without one would be an entry the gate refuses on its next run with "claim moved".'
      );
      process.exit(2);
    }
    process.exit(printEntries(reason));
  }
  process.exit(report(scan(), { strict: args.includes("--strict"), json: args.includes("--json") }));
}

module.exports = {
  collectHelpers,
  scan,
  entryFor,
  printEntries,
  claimHashOf,
  resolvedReading,
  writeFnHashes,
  holdsAHigherBar,
  scanFile,
  report,
  defaultRoots,
  ALLOW,
  SELECTOR_KEY,
  STATE_NAME,
  readWhere,
  readData,
  collectAliases,
  enclosingFunction,
  readsCount,
  returnedCountRead,
  swallowingCatch,
  blankStrings,
  blankStringsKeepingExpressions,
  normalise,
  collectHelpers,
  helperBody,
  readShape,
};
