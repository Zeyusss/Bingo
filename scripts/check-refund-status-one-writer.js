#!/usr/bin/env node
// The order's refund status has one writer per arm and nothing else writes the column.
//
// `orders.refundStatus` is the money state a refund sits in: the queue that pays a hand
// refund reads it, the ledger decides a hold from it, and the wallet refuses to count an
// order whose refund is undecided because of it. It is written by many paths today, and
// that is the finding this check records rather than the thing it pretends away: after
// the order-event writer took `status` and `deliveryStatus`, this column was left with no
// single writer, and the count grew from two to twenty-one in the time it took to file the
// row. A hand count of a growing set is wrong by about a fifth, which is why the set is
// enumerated here, in code, with an entry that names each site and why it writes.
//
// What this protects: the property "every write to orders.refundStatus is a known write".
// Not "there is one writer" - there are twenty - but "a twenty-first cannot appear
// without someone deciding it should". That is the property the row was actually after,
// and it is the one a snapshot list of cases cannot hold.
//
// SCOPE, and it is a decision rather than an exemption: the rule is scoped to the
// `orders` model, not to the name. `order_cases.refundStatus` is a different column - the
// case's own decision state, with five writers of its own - and it shares the name only.
// A rule keyed on the name would police both and be wrong about one, so a write through
// `order_cases` is out of scope here and named in the header rather than allow-listed:
// an allow-list entry for it would read as an exemption from a rule that never applied.
//
// What is a write, and what only looks like one:
//   RS1  a property assignment named `refundStatus` that writes the column - it sits under
//        a data-shaped key of a write call on the `orders` model (`data`, `create`,
//        `update`, `u`, `$set`, `$inc`, `updates`, `$unset`), or it is bound to a variable
//        that reaches such a call in the same file, passed or spread.
//
// A callback handed to a call is neither of those. `recordRefundOnOrder(id, figures, (f) => ({
// refundStatus, ... }))` builds the write's `data` from what the callback returns, so the column
// lands in a statement that names no column at all. That shape is counted and printed rather than
// resolved (`CALLBACK_WRITES_UNRESOLVED`), and a strict run fails when the count moves. Four literal
// sites today, over the two call sites the row named: the provider-refund door's inline arrow, and
// the three return arms of the cancel route's `refundRecord` builder - one of them a shorthand
// property, `return { refundStatus }`, which this walk did not visit at all before this line.
//
// A select (`refundStatus: true`) is a read. A returned object that spreads a row
// (`{ ...subject, refundStatus: "refunded" }`) is a view of that row, and a returned where
// clause is a query: neither writes, and flagging them is how a check teaches the next
// reader to ignore it. A returned literal that carries the column under a `data` key is a
// write descriptor the caller performs, so it is reported at the function that decides it.
//
// NOT COVERED, deliberately rather than left implied:
//  - a patch object built in one file and spread into a write in another. `refundRecord`
//    in order-refund-record.ts is that shape: it names the statuses, and the callers that
//    spread it into their own `data` are in other files. Following it needs a resolver
//    this check does not have.
//  - a write through a helper that takes the field as an argument and builds the data
//    object itself: the assignment is in the helper, which this reads, but the decision to
//    write is not visible here.
//  - a callback the callee writes: counted and printed, not resolved (see above).
//  - an aliased model handle: `calleeModel` reads the receiver's own name, so
//    `prisma.orders.update(...)` resolves to "orders" and a `const o = prisma.orders;
//    o.update({ data: { refundStatus } })` resolves to "o" and is skipped. Nothing does that
//    today, and it is stated here rather than fixed because following an alias is the same
//    resolver this check does not have for cross-file patches.
//  - computed keys, which no site uses.
//  - the value itself, which is RS2 below rather than a gap: this rule says where the column
//    may be written, and RS2 says which word may not be written to it. The two are separate
//    because they answer different questions - a second writer is a defect at any value, and
//    one word is a defect at any writer - and a single rule that said both would report a
//    finding a reader could not act on without first asking which half it came from.
//
// When this fires: a new site is writing orders.refundStatus. Read it, decide whether the
// write belongs to a path that should have one, and add an entry naming the file, the
// enclosing function, the whole normalised statement and why that write is the right one
// there. If the write is in a path that already had a writer, it is the defect: two paths
// that both decide a refund's state is how the column and the log drift apart.
//
// Advisory by default; --strict exits 1 on an unlisted write. Run from the repo root:
//   node scripts/check-refund-status-one-writer.js [--strict] [--json]

const fs = require("fs");
const path = require("path");
const ts = require("typescript");
const { normalise } = require("./count-guard-check");

const RULE = "RS1";
const FIELD = "refundStatus";
const DEFAULT_ROOTS = ["apps", "packages", "scripts"];
// The model this rule is scoped to. See the header: order_cases shares the name and is a
// different column, so a write through it is out of scope by the rule rather than by an
// allow-list entry.
const MODEL = "orders";

// What RS2 cannot read, stated here rather than left to be discovered. The resolver follows
// one import hop and same-file declarations, so a descriptor re-exported through an index file,
// or one built by a call (`refundStatusOf(order)`) rather than returned from a declaration,
// resolves to nothing. Seven of the twenty-five writes of this column resolve to no word today,
// and every one of them writes the literal `null`: no word is possible there now, but they are
// invisible because of the resolver and not because of the value, and a word put where one of
// those `null`s is would be invisible the same way.
//
// A resolved set is also not a vocabulary. A write whose expression resolves to two words is
// refused only if it can write the forbidden one, so a descriptor that gains a third legitimate
// word and still resolves to two would pass quietly - which is why every descriptor this rule
// resolves through is pinned to its arm set in refund-status-word.spec.ts, the way the wiring
// spec pins the lists. The rule says which word may not be written; the pin says which words a
// descriptor may write, and a change to either is a change a person has to read.
//
// RS2: the word a case row may carry and an order row may not.
//
// `manual_settled` is a decision recorded on a case - a person settled it by hand, or a bank
// returned the money - and it is a state of `order_cases.refundStatus`, not of this column.
// Three writers put it on a case row (case-decision.ts:784, :934, :1179) and none puts it on
// an order. The readers of `orders.refundStatus` accept it only because a decided refund is a
// fact whether the column or the case says so, and a list is the cheapest way to say that. The
// cost of the list is that the word now looks writable here, so the rule is mechanical: no
// write to this column may set it. If a path ever needs to say "a person settled this" about
// an order, the answer is the ledger or the case row, not this word in this column.
const WORD_RULE = "RS2";

// RS3: a write that puts the row into `manual` says what happens to the refusal stamp.
//
// `refundProviderRefusedAt` records that the provider answered and refused. Every reader pairs it
// with the status - `providerRefusedRefund` answers true only when the stamp is set AND the status
// is `manual` - so a stamp is silent while the row is refunded, pending or has no status, and it
// only reaches a sentence when the row is `manual`. That is exactly why the write that sets
// `manual` is the one that has to decide the stamp's fate:
//
//  - the arm where the provider refused this refund writes the stamp, so the buyer's sentence can
//    name the refusal;
//  - any other arm that reaches `manual` - a case decision paying by hand, an undone cancellation
//    restoring the pre-cancel state - writes it null, because the manual obligation it is writing
//    is not the one a provider refused, and a stamp left behind pairs with it and prints a refusal
//    of a refund nobody refused.
//
// The rule is scoped to `manual` and not to every write of the column, and that is a measurement
// rather than a convenience: a settle moves the row off `manual`, and every reader needs `manual`,
// so a stamp left on a settled row says nothing to anyone. Requiring the stamp on all 29 writes
// would make the column current-state instead of history and would falsify the header of
// packages/utils/refund-refusal.ts, which is the reason the pairing exists at all.
//
// What it cannot see is the five spread patches named beside SPREAD_PATCH_BUILDERS: this walk does
// not enter a patch builder, so a `manual` decided inside one would be invisible. Measured, neither
// builder can write it - `refundRecord(refunded, total)` in order-refund-record.ts writes
// `refunded ? "refunded" : "pending"`, and `settledRefundRecord` spreads `refundRecord(true, ...)`,
// so it writes `refunded` - and the five sites are named in the run's scope line so a new one is
// visible rather than assumed covered.
const STAMP_RULE = "RS3";
const STAMP_FIELD = "refundProviderRefusedAt";
// RS4: the cancel door's `manual` writes say WHICH refusal the row carries.
//
// RS3 asks a `manual` write to decide the stamp's fate, and that is the right question for every
// write in the tree: the stamp is history, and a write that sets the status has to say what the
// history is on the row it leaves. It is not enough for the door that can receive two different
// refusals. A refused SEND writes the stamp and a refused CHECK does not, so after that pair the
// stamp answers one direction only, and a reader that needs the other one has to infer it from an
// absence - which is how a refused-check row came to print the sentence for a send that never
// happened.
//
// So the rule is scoped to `cancelOrder` and to the column that carries both: every write there
// whose words can put `manual` on the status names `refundRefusalKind`. Scoped rather than
// tree-wide because no other writer of `manual` has a provider refusal to record - a case decision,
// a settle and a reverted cancellation write a hand refund that nobody refused, and demanding the
// field there would be demanding a value that is always null.
const KIND_RULE = "RS4";
const KIND_FIELD = "refundRefusalKind";
// RS5: a write that decides the stamp's fate decides the kind's, everywhere in the tree.
//
// RS3 asks every `manual` write to say what happens to the stamp, and RS4 asks the cancel door which
// refusal the row carries. Neither covers the shape that made the column inert: a write that CLEARS
// the stamp - a case decision paying by hand, a reverted cancellation, a refund state re-marked, the
// dispute route recording an attempt that was not refused - and leaves `refundRefusalKind` standing
// on the row. `providerRefusalOf` reads the kind before it looks at the stamp, so on that row it
// answers a refusal the write has just erased, and the buyer's sentence and the operator's line both
// print it. The stamp and the kind are one fact: whichever way a write decides the stamp, it decides
// the kind the same way.
//
// Tree-wide rather than scoped, unlike RS4, because this is not about recording a refusal - most of
// these writes have none to record, and RS4 is right that demanding a value there would demand a
// null. It is about not leaving one behind, which is every writer's business. The rule reads the
// statement's text for both names, so a write that pairs them through a variable satisfies it and a
// comment cannot.
//
// THE ONE SHAPE NO TEXT RULE HERE CAN SEE: `data: { ...refundRecord(...) }`. A patch builder spread
// into a write names neither column, so a statement can clear the stamp and leave the kind without
// either name appearing in it - and spreading a builder is the ordinary way to write this, not an
// exotic one. RS4 covers the single such writer that exists today (`cancelOrder`'s `refundRecord`)
// only because RS4 is scoped to that function; a second builder, or the same one spread in a second
// door, is invisible to both rules. What would close it is a resolver this walk does not have, the
// same gap SPREAD_PATCH_BUILDERS counts for the status column rather than pretending away. So
// "tree-wide" here means every statement that NAMES the stamp, and a builder-spread write is the
// named exception - counted where it can be counted, and written down where it cannot.
const PAIR_RULE = "RS5";
const KIND_FN = "cancelOrder";
const MANUAL_WORD = "manual";
const CASE_ONLY_WORD = "manual_settled";

// Which files count as source. `scripts/` holds plain JavaScript that writes the column -
// scripts/backfill-refund-owed.js flips a row out of manual_pending - and the first version of
// this walk read only .ts/.tsx, so growing the roots to include scripts/ on its own would have
// found nothing and the census would have stayed at twenty while claiming a directory it could
// not see. The extensions and the roots are two halves of one scope and are tested together.
const SOURCE_FILE = /\.(ts|tsx|js|mjs|cjs)$/;
const TEST_FILE = /\.(spec|test)\.(ts|tsx|js|mjs|cjs)$/;

const WRITE_CALLEES = new Set([
  "update",
  "updateMany",
  "updateOne",
  "create",
  "createMany",
  "upsert",
  "findOneAndUpdate",
  "findOneAndReplace",
  "$runCommandRaw",
]);

const WRITE_KEYS = new Set(["data", "create", "update", "u", "$set", "$inc", "updates", "$unset"]);

// The patch builders this census cannot walk, and the count it expects to find.
//
// A patch object built in one function and spread into a `data` object puts the column on a row
// without the statement saying so, and this walk reads statements. The header says that is out of
// scope; the run used to print "27 of 27 allow-listed, 0 unlisted" and say nothing about it, which
// is a clean count over a population it did not examine - the defect this file exists to find,
// committed by the file itself. #2272's first draft was exactly that shape.
//
// The fix is the number, not a resolver. The names below are the builders in this tree that set
// `refundStatus` somewhere other than the write; every spread of one into a `data` object that does
// not also name the column is counted and printed, and a strict run fails when the count moves off
// the number recorded here, so a cut that adds one has to be read rather than absorbed.
const SPREAD_PATCH_BUILDERS = new Set([
  "refundRecord",
  "settledRefundRecord",
  "refundStatusPromotion",
  "providerRefundWrite",
]);

// Five when this was written: orders.ts:1415, :1468, :1612 and shared.ts:510 spread
// settledRefundRecord/refundRecord through withOrderEvent's write spec, and order-refund-record.ts:457
// spreads refundRecord inside recordRefundObligation.
//
// One now, and the drop is the population moving rather than the census getting better: #2741 changed
// those four arms to spread `...(settledForClose ?? refundRecord(...))`, and the record is built above
// the call, so the spread no longer carries a builder the census cannot walk inside. The remaining one
// is order-refund-record.ts:457, which is the shape the count exists for - a patch this file still
// cannot see into. A cut that adds one is a site to read, not a number to bump.
const SPREAD_PATCHES_UNRESOLVED = 1;

// The writes this census cannot follow through a callback, and the count it expects to find.
//
// `recordRefundOnOrder` takes its data as a callback: the caller writes `({ figures }) => ({
// refundStatus: ... })` and the function builds `const projection = { where, data: data(figures) }`
// and writes THAT. None of the three statement shapes this walk accepts reaches it - the literal is
// an arrow's body, so it reads as a returned view, and the write it lands in names `projection`
// rather than the column. Two call sites write `refundStatus` this way (the provider-refund door and
// the refund-record builder), and before this line the run printed "0 unlisted" over a population
// that did not include them.
//
// Like the spread count, this is the number rather than a resolver: every callback handed to a call
// whose literal names the column is counted and printed, and a strict run fails when the count moves
// off the number recorded here, so a cut that adds one has to be read rather than absorbed.
const CALLBACK_WRITES_UNRESOLVED = 4;

const OPERATORS = /^(decrement|increment|set|multiply|divide|push)$/;

// The keys that make an object a write descriptor rather than an element of a query: `updateMany`
// and `$transaction` take `{ where, data }` directly, so a literal carrying one of these inside a
// collection callback is a write that callback produced, not a report row.
const DESCRIPTOR_KEYS = new Set(["where", "data", "update", "create", "$set"]);

const carriesDescriptorKey = (literal) =>
  Boolean(
    literal &&
      ts.isObjectLiteralExpression(literal) &&
      literal.properties.some((prop) => ts.isPropertyAssignment(prop) && DESCRIPTOR_KEYS.has(propKey(prop)))
  );

// The calls that take a callback and hand back a collection or a verdict rather than writing it.
// A literal carrying the column inside one of these is an element of a query or a report.
const COLLECTION_CALLEES = new Set([
  "map",
  "flatMap",
  "filter",
  "forEach",
  "some",
  "every",
  "reduce",
  "reduceRight",
  "sort",
  "find",
  "findIndex",
  "findLast",
  "join",
]);

const ALLOW = [
  {
    rule: "RS1",
    file: "apps/order-service/src/controllers/order/reconciliation.ts",
    fn: "closeLostChargeback",
    count: 2,
    stmt: "const unstamped = await tx.orders.updateMany({ where: { id: order.id, refundStatus: \"disputed\" }, // The figure decides, as it does in the two arms above (row 4,439): a disputed row that // records a refund which really went back keeps it priced rather than losing it with the // stamp, and the marker records that the provider reported none on it. data: { ...(disputedClose.keepsStatus ? { refundStatus: \"refunded\", refundSettledMinor: disputedClose.settledMinor, ...(disputedClose.saidNoneAt ? { refundProviderSaidNoneAt: disputedClose.saidNoneAt } : {}), } : { refundStatus: null }), }, });",
    reason:
      "The disputed stamp's clear, and the second statement in this close that writes the column: the arm above ends a queued refund, and this one takes back the word the dispute handler left, scoped to the value this close read. Row 4,439 gave it the same guard as the arms above - refunded with the settled figure and the provider-said-none marker when the row's own figure records a refund, null when it does not - because a disputed row that carries real money must not lose it with the stamp. Two statements, two entries: the census covers one statement each, and this one is here rather than folded into the other because a reader looking for who clears a disputed word should land on the line that does it.",
  },
  
  {
    rule: "RS1",
    file: "apps/order-service/src/utils/case-decision.ts",
    fn: "settleManualRefund",
    stmt: "await tx.orders.updateMany({ where: { id: orderCase.orderId, refundStatus: \"manual_pending\" }, data: { refundStatus: \"refunded\", // The cap goes with its base, the way every other clear of this column does: a // base left behind prices a row that owes nothing, and the next cap written from it // would be measured from money that is already counted. refundOwedMinor: null, refundSettledBaseMinor: null, refundNote: null, refundNotifiedAt: null, }, });",
    reason:
      "A declared second writer of this word, and the reason it is not the first one. The other writer of `refundStatus: \"refunded\"` is the webhook's guarded updateMany in createOrder, and by design that one refuses a row whose case is working it - that refusal is this cut's first half, and it is what leaves the provider's money on the order's log instead of on the row. So the webhook cannot be called for the row this close exists to finish: it would write nothing at all. The close has to write inside the settle's own transaction, beside the case row and its settle event, so a row that moved under it rolls back with them instead of leaving a case closed on an order another route owns. The where is what keeps it to one row and one state: it pins `refundStatus: \"manual_pending\"`, the state the transaction read, so a row another route took matches nothing and this write states nothing about it. It is reachable only when the order's log carries a provider refund that reached the order's total, so it cannot state that money went back on a row where it did not.",
  },
  {
    rule: "RS1",
    file: "apps/order-service/src/controllers/order/orders.ts",
    fn: "cancelOrder",
    stmt:
      "const capWrite = await prisma.orders.updateMany({ where: refundRecordWhere({ orderId: order.id, statusAsRead: order.refundStatus ?? null, refundedMinor: order.refundedMinor ?? null, refundSettledMinor: (order as any).refundSettledMinor ?? null, }), data: { refundStatus: null, ...(carriesOwed ? { refundOwedMinor: queued.owedMinor, refundOwedSource: \"cap\", refundSettledBaseMinor: queued.baseMinor, } : { refundOwedMinor: null, refundOwedSource: null, refundSettledBaseMinor: null }), refundNote: carriesOwed ? \"The payment provider's answer for this order could not be attributed to it, so nothing here is an instruction to send: a person has to read the provider first. The figure recorded is what is owed on the order if the provider shows nothing has gone back.\" : \"The payment provider's answer for this order could not be attributed to it, and nothing is owed on this cancellation: the order had already had the whole payment returned.\", }, });",
    reason:
      "Re-keyed on 2026-12-21, when the arm stopped choosing its shape by whether the cap priced anything. The arm cannot attribute the provider's answer, so it knows nothing about whether the money moved; the cap is arithmetic about what is owed and the arm is a decision about what we know, and keying the arm on the cap let a row whose commitment had no carrier turn into an instruction to a person to pay money nobody had read the provider for. The write now always records `refundStatus: null` - nothing in it tells a person to send - and carries the owed figure when the cap prices one, because the money is owed and dropping the figure is the other failure. The where is unchanged: the cancel door's own record filter, pinned to the status and the two figures it read, so a settlement that moved the row during the provider round trip matches nothing rather than queueing a stale cap. Re-read on 2026-12-28, when the cut that appended a commitment for this cap was refused and the append came out: nothing moved on this arm, so there is no movement to record, and the cap stays a column figure that `refundOwedReading` prices and the case decision's capacity check reads. The write is back on the root client, its count is read, and a zero means the row moved under the pin - logged as the record not landing, with the cancellation standing either way.",
  },
  {
    rule: "RS1",
    file: "apps/order-service/src/controllers/order/orders.ts",
    fn: "cancelOrder",
    stmt: "await prisma.orders.updateMany({ where: refundRecordWhere({ orderId: order.id, statusAsRead: order.refundStatus ?? null, refundedMinor: order.refundedMinor ?? null, refundSettledMinor: (order as any).refundSettledMinor ?? null, }), data: refusedNothingToSend ? nothingOwedRecord() : { refundStatus: \"manual\", // No refusal stamp, because nothing was refused. This arm is the pre-flight // `refunds.list` read answering permanently: a refused CHECK, where no refund was // ever sent. `providerRefusedRefund` reads the stamp as \"the provider answered and // said it would not send this refund\", and it feeds the buyer's failed-refund line, // the admin's `manual_refused` word and the order log - so a stamp here tells three // readers that a send was refused that never happened. The row is manual, the note // says the check failed, and the sibling door onto the same provider answer // (`refundRefusedByProvider` above, which stays false for it) already says so. // // Written null rather than left alone: a `manual` write decides the stamp's fate, // and this obligation is not the one a provider refused. A stamp left behind on this // row pairs with the status and prints a refusal of a refund nobody refused - which // is the same defect in the other direction. refundProviderRefusedAt: null, // And the positive fact beside it: the refusal this row did get is a refused CHECK, // which is what the queue's note and the withheld confirm control read. The stamp // stays null because no send was refused; this column is how a reader can tell the // two apart without inferring anything from an absence. refundRefusalKind: \"refused_check\", // The provider WAS asked: this arm exists because `refunds.list` answered. So the // reading is `unknown` and it is dated, the same answer the sweep writes for the // same response (`providerStateOnHandOver`, settle-pending-refund.ts:685) and the // same one the record write below gives the returned spelling of this reason. Null // here said nobody asked, which is the opposite of what this arm knows. refundProviderState: \"unknown\", refundProviderReadAt: new Date(), ...(refusedQueued.owedMinor === null || !isSendableRefundMinor(refusedQueued.owedMinor) ? { refundOwedMinor: null, refundOwedSource: null, refundSettledBaseMinor: null } : { refundOwedMinor: refusedQueued.owedMinor, refundOwedSource: \"cap\", refundSettledBaseMinor: refusedQueued.baseMinor, }), refundNote: \"The payment provider refused the refund-state request permanently, so the refund needs a person: check the provider before sending anything.\", }, });",
    reason:
      "The same writer as the entry above, in the second arm of the same door: a provider whose refund-state CHECK refused to answer permanently. It writes `manual` for the reason the unattributable arm does - a person has to read the provider and settle it, and a `pending` row would spend a day of sweep retries on a failure asking again cannot change - and, like that arm, it writes no refusal stamp: `providerRefusedRefund` reads the stamp as a send the provider answered, and no send was attempted here. `refundProviderRefusedAt: null` rather than an absent field, so a stamp an earlier write left behind cannot pair with the status this write sets. Re-keyed on 2026-12-29, when the arm began writing the provider pair: `refundProviderState: \"unknown\"` and its date, because this arm exists precisely because `refunds.list` answered and gave no state - null on this column says nobody asked, which is false on the one arm whose whole existence is that somebody asked and was refused. The count this entry governs is untouched: the arm still writes one row and still does not read its count, and the pair is a reading rather than a second write.",
  },{
    rule: RULE,
    file: "scripts/backfill-refund-owed.js",
    fn: "finishSettledOrder",
    stmt:
      "const closed = await prisma.orders.updateMany({ where: { id: order.id, refundStatus: \"manual_pending\", ...markerPin }, data: { refundStatus: \"refunded\", refundOwedMinor: null, // The base is the marker this cap was measured from, and a cap that is cleared // takes its base with it in the same write (prisma/schema.prisma:584-590): a base // that outlives its cap prices the next one against an older obligation, and the // buyer comes up short by the difference. refundSettledBaseMinor: null, refundNote: null, ...marker, }, });",
    reason:
      "The backfill that finishes an order whose case is already settled: it flips the row out of manual_pending into refunded and clears the amount, the base and the note a queued refund carried. The where is the id, the status it is leaving, and the marker figures as the pass read them (row 1498): the status alone let the case settle or the queue settle record a marker between the read and this write and then lose it to a figure this pass measured before it existed. The entry follows the statement rather than the statement being shaped to stay recognisable to the entry - the pin is part of the write, so it is part of what this census lists. The settled marker it writes is the payout's own figure rather than a price this pass computed. A script is a writer like any other, which is why the scan reads scripts/ at all: this is the twenty-first write and the one the roots change was for.",
  },
  {
    rule: "RS1",
    file: "apps/order-service/src/controllers/order/cases.ts",
    fn: "reopenCase",
    count: 2,
    stmt:
      "const cleared = await tx.orders.updateMany({ where: { id: orderCase.orderId, refundStatus: \"manual_pending\" }, data: { // A row whose own figure records money that went back keeps the refund priced: the // reopen withdraws the decision, not the money (row 4,439). The marker says the provider // reported none on a row that says otherwise. ...(refundClose.keepsStatus ? { refundStatus: \"refunded\", refundSettledMinor: refundClose.settledMinor, ...(refundClose.saidNoneAt ? { refundProviderSaidNoneAt: refundClose.saidNoneAt } : {}), } : { refundStatus: null }), refundOwedMinor: null, refundSettledBaseMinor: null, refundNote: null, }, });",
    reason:
      "Re-read on 1 Jan for row 4,439: the reopen still withdraws the case decision, and the status it writes is now decided by the row's own figure through refundCloseWrite - refunded when the figure records a refund that really went back, null when it does not - so this statement carries two arms of one write rather than one. The claim is unchanged: this is the only statement in this function that writes the column, and it is still scoped to the manual_pending the reopen read. Reopening a case takes its own reservation back off the order: the where matches only the status the reservation left, and the data clears the status with the amount, the base and the note in one write, so the order stops saying a refund is owed before the case decides again.",
  },
  {
    rule: "RS1",
    file: "apps/order-service/src/utils/settle-pending-refund.ts",
    fn: "claimAttempt",
    stmt:
      "const claimed = await db.orders.updateMany({ where: { id: order.id, AND: [ { OR: [{ refundStatus: 'pending' }, { AND: [unset('refundStatus')] }] }, ...(attempts === 0 ? [unset('refundAttempts'), unset('refundLastAttemptAt')] : [{ refundAttempts: attempts }]), chargebackLossAbsentWhere(), ], }, data: { refundStatus: 'pending', refundAttempts: attempts + 1, refundLastAttemptAt: new Date(now) }, });",
    reason:
      "The sweep's attempt claim, which is the door an owed-and-unread row enters the machine through. It used to pin `pending` and write no status, so a row with a cap and no status was selected by the queue and then refused here - selected, refused, re-selected for ever, which reads as a stuck queue rather than as a bug. It now takes either origin and names `pending` in its data, because every arm after this one pins that word: a row that entered as anything else would be claimed and then refused by the write that records the refund. The destination is written, never inferred from the origin, so a fourth status cannot arrive here unnoticed. The two origins are one clause inside the existing AND array rather than a second top-level key, because a second AND replaces the first and that is the defect the marking write in this same file was carrying.",
  },
  {
    rule: "RS1",
    file: "apps/order-service/src/utils/order-refund-record.ts",
    fn: "refundStatusPromotion",
    stmt:
      "export const refundStatusPromotion = (input: { orderId: string; /** The committed figure the transaction just left on the order. */ refundedTotalMinor: number; /** True when the money is committed and the provider has not confirmed it. */ pending?: boolean; }) => ({ where: { id: input.orderId, refundedMinor: input.refundedTotalMinor, OR: [ { refundStatus: { notIn: REFUND_DECIDED_STATES } }, { refundStatus: { isSet: false } }, ], }, data: { refundStatus: input.pending ? \"pending\" : \"refunded\" }, });",
    reason:
      "The promotion both money-recording routes write through: a case decision's own recovery (case-decision.ts) and the admin clear of an unattributed refund (cases.ts). They used to spell this clause out inline at each site, so the same guard existed twice and the copy that goes stale is the one nobody reads; the descriptor is returned rather than performed because the two callers add different fields around it (the clear carries the amount, the base and the note), and the clause they must agree on is the where. Two things in it are the rule and not decoration. The figure is pinned to the committed total that transaction just wrote, so a row that moved underneath matches nothing. And the absence arm is load-bearing: refundStatus is optional on this collection, Prisma on Mongo does not match a negated literal against an absent column, and `{ notIn: [...] }` alone would silently skip every order created before checkout wrote the field - the exact population a promotion is for. The value is the caller's own outcome: pending when the money is committed and the provider has not confirmed it, refunded otherwise. Neither caller writes a part, because the seven RefundStatus states have none - partly_refunded is a money state folded from the log, not a column value - and a decision that returns part of the money writes the ledger and the settled marker and leaves this column alone.",
  },
  {
    rule: "RS1",
    file: "apps/order-service/src/controllers/order/orders.ts",
    fn: "createOrder",
    stmt:
      "const marked = await tx.orders.updateMany({ where: { id: order.id, AND: [{ OR: [ { refundStatus: { notIn: [...REFUND_SETTLED_ELSEWHERE] } }, { refundStatus: { isSet: false } }, ], }], }, data: { refundStatus: \"refunded\", // The queue now prices a pending row, so a refund that lands here // after it was priced would keep an amount to send on a row that // owes nothing. Cleared the way the settle route and the case path // clear it. refundOwedMinor: null, refundSettledBaseMinor: null, refundNote: null, updatedAt: new Date(), }, });",
    reason:
      "A provider refund that landed marks the order refunded and clears the owed amount, base and note in the same write, so a row the queue priced before the refund landed cannot keep an amount to send. The where refuses a row already refunded or disputed AND a row a case holds: it now names REFUND_SETTLED_ELSEWHERE, the same three states the recorder in order-refund-record.ts refuses to overwrite, because `manual_pending` is a case's own money - the case recorded the amount a person is about to pay and its route is what settles it. Before this, a provider refund that settled in full on such a row cleared the case's reservation and its note from a webhook that never read the case.",
  },
  {
    rule: "RS1",
    file: "apps/order-service/src/controllers/order/orders.ts",
    fn: "createOrder",
    stmt:
      "const result = await prisma.orders.updateMany({ where: { id: order.id, AND: [{ OR: [ // \"manual_pending\" is a case decision's own state: the case holds // the agreed amount and its own settle route, and its write is // guarded on that exact status. Rewriting the row here moved it out // from under the case, which then matched nothing when it went to // settle and recorded a settlement it had not written - and a // provider refund that later failed left the full total payable by // hand on top of the refund the case had already decided. { refundStatus: { notIn: [\"refunded\", \"disputed\", \"manual_pending\", \"unverified\"] } }, { refundStatus: { isSet: false } }, ], }], }, data: { refundStatus: watchedByTheJob ? \"pending\" : \"manual\", // A state is being written, so the refusal stamp it might have carried goes with the // old one: neither arm here is a provider refusing this refund, and a stamp left // behind would pair with the `manual` arm and tell the buyer a refusal nobody made. refundProviderRefusedAt: null, // The kind is the other half of that record and goes with it. Left behind it is the // same defect from the side the stamp cannot cover: `providerRefusalOf` asks the kind // FIRST, so a row whose refusal was erased here would still answer \"the provider // refused this\", and a refused check would still put the check sentence on a row this // write has just decided nobody refused. refundRefusalKind: null, // The \"confirm it at the provider\" tail is for a refund that is still on its // way. A refund that did not go through has nothing at the provider to // confirm, so it gets the sentence that names what will actually happen to it. refundNote: failedStatuses.length > 0 ? failedWhy(watchedByTheJob) : watchedByTheJob ? why : `${why} A person has to confirm it at the payment provider before this order is settled.`, // A figure is written only when the provider's list was read. `refundedMinor` // on this row is exactly what that list would have corrected, and when the list // could not be read it is the one figure this handler knows to be unverified: // pricing a cap from it puts a definite amount owed in front of a person who is // about to send money, derived from the read that failed. The reader above // refuses to guess and logs \"rather than guessing\" - this write would have been // the guess. A queued row with no owed figure is a shape the queue already // carries (the cancel path queues one), so the note above and the settle route's // own provider read answer the absence. ...(owesNothingYet && refundsNow !== null ? { // Priced by this route from the row, not chosen by a person, and written // beside the figure so a cap and its provenance are one statement. refundOwedMinor: Math.max( 0, orderMinor - Math.round(Number(order.refundedMinor ?? 0)) ), refundOwedSource: \"cap\", // The marker this cap is measured from, taken from the same row the // cap's own refundedMinor came from (row 1300). A separate read is a // second instant: a settlement landing between the row load and that // read leaves the cap priced on one figure and the base recording // another, and the reader then overstates what is owed by exactly that // settlement. This row's read selects refundSettledMinor, so the two // figures are from one instant and no extra query is needed. refundSettledBaseMinor: Math.max(0, Math.round(Number((order as any).refundSettledMinor ?? 0))), } : {}), updatedAt: new Date(), }, });",
    reason:
      "A provider refund that failed or was cancelled promotes the row to pending when the job watches it and to manual when a person has to confirm it at the provider; the guard refuses refunded, disputed, manual_pending and unverified, so this write cannot take a row out from under a case that holds it. Re-read on 2026-12-17, when refundOwedSource began being written in the same statement: the column this entry governs and its guard are unchanged, and the figure is the same write with its provenance added. Re-read on 2026-12-17, when refundOwedSource began being written in the same statement: the column this entry governs and its guard are unchanged, and the figure is the same write with its provenance added. Re-read on 2026-12-20, when the cap guard landed beside it: the figure this write sets is now written only when the provider's refund list was read, so the statement moved and this entry names the statement as it now stands. The guard is not a new column writer - the column this rule governs is still `refundStatus`, still written by the same arm - and a row whose list could not be read is queued with no owed figure rather than priced from the read that failed. The where and the status it writes are unchanged, so a miss still means the row moved past the status this write claimed.",
  },
  {
    rule: "RS1",
    file: "apps/order-service/src/controllers/order/orders.ts",
    fn: "settleManualOrderRefund",
    stmt:
      "const marked = await tx.orders.updateMany({ // The status it read: a sweep that moved the row meanwhile loses here. where: { id: orderId, refundStatus: order.refundStatus as string }, data: { refundStatus: \"refunded\", refundOwedMinor: null, refundSettledBaseMinor: null, refundNote: null, }, });",
    reason:
      "The manual settle marks the row refunded under the status it read, so a sweep that moved the row meanwhile loses the write instead of settling a state it did not price.",
  },
  {
    rule: "RS1",
    file: "apps/order-service/src/controllers/order/orders.ts",
    fn: "cancelOrder",
    stmt:
      "const parked = await prisma.orders.updateMany({ where: { id: orderId, status: order.status, // Both optional columns go through `unset`, not a bare null: a plain null filter // matches nothing on Mongo for a row where the field was never written, and the // point of this pin is to land on the row the undo restored. AND: [unset(\"refundStatus\"), unset(\"refundOwedMinor\")], ...sameNumberAsRead(\"refundedMinor\", order.refundedMinor), ...sameNumberAsRead(\"refundSettledMinor\", (order as any).refundSettledMinor), }, data: { // Manual, not pending. The provider refused this refund, so a retry is not the // next move - a person is - and `manual` is a state the refund queue's own // order-side arm lists (REFUND_QUEUE_LISTED_STATUSES). Pending would be worse than // useless here: the reconcile sweep selects Cancelled rows with pending or // unverified, and this row goes back to its pre-cancel status, so a pending // parked row would be on no clock and in no queue - visible to a reader and // reachable by nobody, which is the defect this write exists to close. refundStatus: \"manual\", // The cancellation was undone and this row's refusal went with it: the manual // obligation written here is the pre-cancel one restored, and no provider refused // it. The stamp that recorded the refused cancellation attempt is an earlier // attempt, so it is cleared rather than left to pair with this state. refundProviderRefusedAt: null, // No refusal belongs to the obligation this write restores: the pre-cancel one // had none, so the kind is null like every other row that never had a refusal. refundRefusalKind: null, refundOwedMinor: debt.owedMinor, refundOwedSource: \"cap\", refundSettledBaseMinor: debt.baseMinor, refundNote: \"The refund this cancellation asked for was refused and the order was put back as it was. The order had already committed more than it has sent, so the rest is still owed: a person has to settle it.\", updatedAt: new Date(), }, });",
    reason:
      "The undo's reverted arm writes the status on the row it has just restored, and only there: a cancellation whose refund the provider refused leaves the debt the cancellation could not settle, and on a row whose committed figure already covered the order that debt would otherwise have no status, no queue and no figure. It is a compare-and-set on the row the undo wrote - the status, the absence of a refund status and both figures are pinned - so a row that moved in between is left alone and an admin is told. Manual, not pending, because a person is the next move after a provider refuses a refund and the reconcile sweep will never select this row: it takes Cancelled rows whose status is pending or unverified, and the undo restores the row to the status it was cancelled from. Pending here would be a status nothing reads again - on no clock and in no queue. Re-keyed on 2026-12-19: the comment inside this statement now names the queue's listed constant rather than the narrower one, because the queue lists `unverified` as well and the parenthetical had become a wrong answer. The write, its where and its data are unchanged, and a zero on it still means the row moved under the undo.",
  },
  {
    rule: "RS1",
    file: "apps/order-service/src/controllers/order/orders.ts",
    fn: "settleManualOrderRefund",
    stmt:
      "const settled = await tx.orders.updateMany({ // The status it read, so a row that moved (a live pending refund the // job settled meanwhile) is left alone - and the three figures the payout // was priced from, so a settlement that lands without moving the status // cannot be paid at a price taken before it. where: { id: orderId, // The status guard is the row's own status, except on a person-priced row, which has // none: the writer that put the figure there writes no `refundStatus`, so the guard // is the column's ABSENCE plus the source the figure came from. Measured on the // adapter: `{ refundStatus: null }` matches an explicit null and not an absent // column - so the status clause this write used would have matched nothing on the // row the queue now offers, and the payout would have answered 409 with no record. // `{ isSet: false }` is the missing-state predicate; `unset()` would admit an // explicit null as well and let this write close a row something else nulled. ...(personPriced ? { refundOwedSource: \"person\", AND: [ { refundStatus: { isSet: false } }, ...pricedAsRead, ...(closesAsChargebackLoss ? [unset(\"chargebackLossClosedAt\")] : []), ], } : { refundStatus: order.refundStatus as string, // The claim on the close arm, in the write's own filter: two admins pressing at // once both pass the read above, and only the first finds the row still // unstamped. `unset` for the same reason as the queue's clause: a bare null // never matches a row that has not carried the column, which is every row this // close is for. AND: closesAsChargebackLoss ? [...pricedAsRead, unset(\"chargebackLossClosedAt\")] : pricedAsRead, }), }, data: { // Row 1298: a row closed because the bank already returned the money keeps the refund // state it had. \"refunded\" would price it as a full refund on the seller's side - // netRevenueOf reads a refunded row carrying no amount as the whole order - while the // chargeback debit already carries what the bank took, so one payment would be debited // twice. The loss columns and the note below are what say this row is closed. refundStatus: closesAsChargebackLoss ? (order.refundStatus as string) : \"refunded\", // refundedMinor already carries the committed amount, written by // whichever path put this order in the queue. Adding it again here // would record one payout twice. Absent is not zero: the cancel path // queues a row with refundOwedMinor and no amount, because at pending // time nothing had gone back yet - so an absent amount is filled in // below, from what has gone back once this payout lands, and a present // one is left alone. // The cap and the base go together, and the base stays null here as a // decision rather than an omission. A base is the marker a cap was written // beside, so a reader can tell money that settled since the cap from money // that settled before it; clearing the cap leaves no committed decision for a // base to be a base of. Carrying the old one forward, or writing this row's // marker into it, would tell a later reader that a cap was written at a figure // no cap ever saw. A later cap sets its own base from the marker it reads. refundOwedMinor: null, refundSettledBaseMinor: null, refundNote: closesAsChargebackLoss ? chargebackLossClosedNote(pricedOwedMinor, chargebackLossMinorAcknowledged, owedMinor) : null, // The stamp, written by the only route that closes a row on its loss. ...(closesAsChargebackLoss ? { chargebackLossClosedAt: new Date() } : {}), // The money moved by hand, so the marker that says how much has moved records // it here, in the write that moves the status: raised by what this payout sent, // never assigned to the decision's figure, so a provider partial that landed // earlier is added to instead of replaced (row 1303). Nothing owed means no // money moved, and the stamp is left as it was. ...(owedMinor > 0 && !closesAsChargebackLoss ? settledMarkerFor({ currentMarker: order.refundSettledMinor ?? null, statusBefore: order.refundStatus, amountMovedMinor: owedMinor, committedTotalAfterMinor: goneBackMinor, now: new Date(), }).data : {}), }, });",
    reason:
      "The manual settle marks the row refunded under the status it read, so a sweep that moved the row meanwhile loses the write instead of settling a state it did not price. Re-read on 2026-12-20 for row 1298, when this statement gained a conditional status: on the arm that closes a row whose chargeback loss is recorded it sets the status it read, and on every other arm it sets refunded. The conditional is a deliberate non-promotion - the bank already returned the money, and promoting the row would price it as a full refund on the seller's side while the chargeback debit already carries the loss, so one payment would be debited twice. Both values the census cannot read are states of the row the function has already read: order.refundStatus is the status the where pins, so writing it back is a no-op that keeps the guard's meaning, and refunded is the arm this entry has always described. The column still has one writer per arm in this function, the where is still the id plus the status it read, and the close arm sends nothing and writes no ledger row. Re-read on 2026-12-20 for the stamp that closes the row: the statement gained `chargebackLossClosedAt` in its data on the close arm only, and the same field as an unset claim in its where, so a second press loses the write the way a moved row does - unset and not a bare null, because a null filter matches nothing on Mongo for a row that never carried the column, which the integration flow proved on a fresh database. The stamp says a fact `refundStatus` cannot say and must not say: a person closed this row on the chargeback loss, and no refund was sent from here. `refundStatus` stays `pending` on that arm on purpose - the money genuinely did not move from us, and a row marked refunded is priced at the whole order by netRevenueOf while the chargeback debit already carries the loss, so one payment would be debited twice. The column this rule governs is untouched - `refundStatus` is still the status it read on the close arm and `refunded` on every other - and a zero on the close arm now means either the row moved or it was already closed, both of which are the guard working. Re-read on 2026-12-20, when this cut admitted a person-priced row: the guarded statement moved, because the status clause is now conditional - the ordinary row still pins the status it read, and a person-priced row pins the column's ABSENCE plus the source the figure came from, alongside the same three figures this reason has always named. A miss therefore still means the row moved: the status it read is no longer the one it holds, or the figure the payout was priced from is not the figure on the row. Zero still means nothing was recorded. Re-read again for the widened close: the statement gained the three-argument note call (promised, returned, not sent) and the marker gate gained `!closesAsChargebackLoss`, because a close over a remainder sends nothing and must not record the remainder as money that moved. The status column is untouched by both - the close arm still writes back the status it read - so the rule this entry polices is unchanged and the statement is what moved.",
  },
  {
    rule: "RS1",
    file: "apps/order-service/src/controllers/order/payment.ts",
    fn: "placeOrders",
    stmt:
      "placed = await tx.orders.create({ data: { userId, shopId, // The number the buyer reads out, written with the row it belongs to. See // prisma/schema.prisma for why it is a label and never a key. orderNumber: orderNumbers[shopIndex], total: orderTotal, status: \"pending_payment\", // The version this row is born at. Written rather than left to the schema // default, because a row that arrives without one cannot be pinned by any // typed filter (stateVersion is a required Int, so Prisma will not build a // null one), and a write that cannot pin a row drops the caller's update // with no error anywhere. A create that leaves it out is what the // create-site pin reds on (order-state-version-create-site.spec.ts). stateVersion: 0, sessionId, // The abandonment cron uses this instead of createdAt, so a // buyer who keeps the checkout page open keeps their hold. checkoutExpiresAt: new Date(Date.now() + RESERVATION_MS), deliveryStatus: \"Ordered\", // Written as null so the field exists; the review rules also // accept it absent for orders created before this. deliveryDisputedAt: null, refundStatus: null, shippingAddressId: selectedAddressId || null, shippingAddressSnapshot, // What delivery cost this order, copied rather than joined. A zone's price is an // editable business figure; an order placed at one price must not re-price itself // because somebody edited the zone afterwards, and the same is true of the promise. // Null on an order placed before delivery was priced - which reads as \"not priced\", // never as free. shippingFeeMinor: shopOrder.shippingFeeMinor, shippingZoneKey: shopOrder.price.zoneKey, promisedDeliveryDays: shopPromise.days, promisedDeliveryService: shopPromise.service, promisedDeliverySource: shopPromise.source, couponCode: shopDiscount > 0 ? validatedCoupon!.code : null, // Row 1357: the terms as they were, beside the code and the amount. Without it a // screen can only read the coupon row, which is the code's terms today. couponSnapshot: shopDiscount > 0 && validatedCoupon ? (validatedCoupon.terms as any) : null, discountAmount: shopDiscount, items: { create: shopItems.map((item) => ({ productId: item.id, quantity: item.quantity, price: item.sale_price, selectedOptions: item.selectedOptions as Prisma.InputJsonValue, personalizationData: item.personalizationData || null, // Recorded so a line can be told from its sibling size, // and so the cart clearing below can find the exact line // that was bought. variantKey: item.variantKey || null, })), }, }, });",
    reason:
      "The create writes the row's first refund state with the order it belongs to: an order is born with no refund decision, and the column is written at the insert rather than left to a reader to assume absent. Re-keyed on 2026-12-20 because the statement GAINED a column rather than lost a guard: the create now writes `stateVersion: 0` beside `refundStatus: null`, both at the row's birth, so the stateVersion create-site pin has a product create that cannot leave a row unpinnable. The clause this rule is about is untouched - `refundStatus: null` is still written at the insert, in the same statement, with the same value - and the exemption's reason is still the right one for the reason it was written: a row has to carry its first refund state from the moment it exists, or a reader has to assume an absent one. Read this entry as a statement that grew, not as a refusal that was silenced. Re-read on 2026-12-21 for row 1357: the statement gained `couponSnapshot`, the coupon's terms as they stood at the sale, written beside the code and the amount on the same create. The clause this rule is about is untouched - `refundStatus: null` is still written at the insert, in the same statement, with the same value - so this is the second time the entry has followed a statement that grew rather than a guard that moved. Re-read on 2027-01-01, when the checkout began pricing delivery: the create gained five columns and their comment - `shippingFeeMinor`, `shippingZoneKey`, `promisedDeliveryDays`, `promisedDeliveryService` and `promisedDeliverySource` - because an order placed at one price must not re-price itself off a zone table an administrator can edit afterwards. The clause this rule is about is untouched: `refundStatus: null` is still written at the insert, in the same statement, with the same value, so the exemption's reason is unchanged - a row carries its first refund state from the moment it exists, or every reader has to assume an absent one. This is the third time this entry has followed a statement that grew rather than a guard that moved, and the delivery columns are the same shape as `stateVersion` and `couponSnapshot` before them: columns beside the birth state, not a change to it. Re-read on 2027-01-02, when delivery began charging each order its own fee: the create no longer writes one destination figure to every row. The cart is split into orders once, before the session is written, and this row writes the fee that split gave it (`shopOrder.shippingFeeMinor`) beside the goods figure the same split produced. The clause this rule is about is untouched: `refundStatus: null` is still written at the insert, in the same statement, with the same value, so a row still carries its first refund state from the moment it exists. This is the fourth time this entry has followed a statement that grew rather than a guard that moved, and the delivery columns are the same shape as `stateVersion` and `couponSnapshot` before them: columns beside the birth state, not a change to it. Re-read on 2027-01-02, when a shop on its own delivery table began pricing its own parcel: the zone key this row writes is now the one that priced THIS parcel (`shopOrder.price.zoneKey`) rather than the single destination figure the whole cart used to share, because two shops in one cart can be priced by two different tables. The clause this rule is about is untouched: `refundStatus: null` is still written at the insert, in the same statement, with the same value, so a row still carries its first refund state from the moment it exists. This is the fifth time this entry has followed a statement that grew rather than a guard that moved.",
  },
  {
    rule: "RS1",
    file: "apps/order-service/src/controllers/order/reconciliation.ts",
    fn: "closeLostChargeback",
    count: 4,
    stmt:
      "const closed = await tx.orders.updateMany({ where: closeWhere, data: { needsReconciliationAt: null, reconciliationClearedAt: now, reconciliationClearedBy: req.user.id, reconciliationClearedReason: reason.slice(0, 500), // The loss is named, not written as a bare figure (row 2054). The columns are the roll-up of // the disputes the order names, and this close can land on a row that already carries an // earlier loss on the same payment: writing the figure here would replace that loss with // this one. The id is named with this write and the figure recomputed from the ledger below, // which is the same derivation every other arm uses. // // A row whose dispute id cannot be read keeps the old write, because a figure with no // identity cannot be recomputed and dropping it would report the seller's revenue as whole. ...(lossIdsToName.length > 0 ? { chargebackLossIds: { push: lossIdsToName } } // The bank's figure, written BEFORE the sync on purpose, because the ledger writer // prices this order's debit FROM this column: `chargebackEntryFor` caps the debit at // what the shop earned and at this figure, so a row that reaches the sync with no // figure recorded is debited the whole earning - a bank that took 100.00 taking 306.00 // out of the wallet. It is overwritten below with the debit the sync actually wrote, so // what the order keeps is the wallet's figure and the request is only the cap's input. : { chargebackLostMinor: amountMinor, chargebackLostAt: now }), // The queued refund ends here. Nothing is sent and nothing is owed: the // provider holds no refund on this payment, and the buyer's money came back // through the bank. Left behind, the status would keep the row in the refund // queue asking a person to pay money the bank already returned. ...(abandonedRefund ? { // The row's own figure decides the status (row 4,439): the committed figure below // is what the marker says moved, and when it is real the close keeps the refund // priced instead of erasing it, with the marker saying the provider reported none. ...(abandonedClose.keepsStatus ? { refundStatus: \"refunded\", refundSettledMinor: abandonedClose.settledMinor, ...(abandonedClose.saidNoneAt ? { refundProviderSaidNoneAt: abandonedClose.saidNoneAt } : {}), } : { refundStatus: null }), refundOwedMinor: null, refundSettledBaseMinor: null, // The committed figure ends at what the marker says actually moved - the // invariant this file states above the reservation arm: after a release, // refundedMinor equals refundSettledMinor, and only money that really went // back stays recorded as refunded. Assigning the marker is that invariant by // construction, where subtracting a reservation would not be: there is no base // to price from here, because this same write nulls the base the reservation // arm prices its release from. An absent marker means no refunded money is on // record and the figure goes with it; a marker at zero says the same thing // written down; a marker above zero is the money that moved, and it stays. refundedMinor: settledToRecord, refundNote: `The refund queued on this order was not sent: the bank took the payment back through a chargeback and the payment provider shows no refund on it. Abandoned by the reconciliation close: ${reason}`.slice( 0, 500, ), } : {}), // The reservation arm ends the same way and for the same reason. A hand refund // the chargeback cancelled is not a refund anybody will send: the bank already // returned the buyer's money. Left on the row, manual_pending keeps // reservedRefundHoldMinorForShop reading a live reservation, so the seller's // available figure stays reduced for a payout that will never happen. // // The refund queue will not pay this row: it excludes a row carrying a loss, through // `chargebackLossAbsentWhere` (packages/utils/reconciliation-chargeback.ts) - the rule, // named rather than a line, because the line this cited had drifted off the arithmetic it // claimed to be. The case's own close releases a reservation on // the case path instead (case-decision.ts:579), so this close is not the only // writer that releases one. // // The note is the one order-cancel's loss branch writes, so every loss path says // the same sentence about the same event. ...(reservationRefund ? { // Same rule, same guard (row 4,439): a row whose own figure records money that // went back keeps it priced when the reservation comes off. ...(reservationClose.keepsStatus ? { refundStatus: \"refunded\", refundSettledMinor: reservationClose.settledMinor, ...(reservationClose.saidNoneAt ? { refundProviderSaidNoneAt: reservationClose.saidNoneAt } : {}), } : { refundStatus: null }), refundOwedMinor: null, refundSettledBaseMinor: null, refundNote: CHARGEBACK_LOSS_NO_REFUND_NOTE, } : {}), }, });",
    reason:
      "Re-read on 1 Jan for row 4,439: the refund arms in this statement write their status from refundCloseWrite's answer instead of always nulling it, so a row whose own figure records a refund that really went back keeps it priced and carries the marker saying the provider reported none. Same statement, same closeWhere, same arms - what changed is which value an arm writes, not who writes it. A reconciliation close that ends a queued refund writes the loss stamp and, in the abandoned-refund and reservation arms, clears the status with its amount, base and note. Two arms of one close, each matching only the rows the close read - hence two entries, one per occurrence of the same statement. Row 2054 re-read: the statement moved with the loss it records - the id is named and the figure recomputed from the ledger in the same transaction, and the close still writes the loss on the order it read, matched by closeWhere, so a row that moved is still left alone. Re-keyed on 2026-12-31 for row 3449: the reservation arm's comment inside this statement cited settle-pending-refund.ts:243 for an exclusion that is not in that file, and it now names `chargebackLossAbsentWhere` instead. The comment moved, the write did not: same two arms, same values, same closeWhere.",
  },
  {
    rule: "RS1",
    file: "apps/order-service/src/utils/case-decision.ts",
    fn: "settleManualRefund",
    count: 2,
    stmt:
      "const released = await tx.orders.updateMany({ where: { id: orderCase.orderId, refundedMinor: reserved, ...sameNumberAsRead(\"refundSettledMinor\", fresh?.refundSettledMinor), refundStatus: reservationHoldingStatusClause(fresh?.refundStatus), }, // The status moves with the figures, so the order stops carrying a stale // `manual_pending` token. It is not a queue leak: the order-side queue arm excludes // a recorded loss (`chargebackLossAbsentWhere`, orders.ts:5898-5912), and the case // arm drops the row the moment this transaction writes the case `manual_settled`. // What the stale token does is misdescribe the order to every other reader of the // column, and it leaves the row in a state the settle and reopen routes both refuse. // On a loss recognised by amount alone, the seller's card reads the held row with no // cap as unpriced and says a person is needed, on a case that is now settled; a row // carrying `chargebackLostAt` takes the card's lost-chargeback arm before it reaches // that, so the narrower shape is the one this names. // // Null is the state the sibling lost-chargeback close leaves, and the honest one // here: nothing is owed to the buyer and nothing was paid by us. It is not // \"refunded\", which would claim a refund we made and would be priced from // `refundedMinor` by readers using netRevenueOf. // // The notice stamp goes in the same write. It is per entry into \"manual_pending\", // and this transaction is the end of that entry: left set, the next entry into // \"manual_pending\" would not notify anyone, because the claim at :2345-2353 only // matches an unset stamp. The hand-payout settle clears it in its own compare-and-set // ahead of its status write (:1001-1016) because that write changes the value the // clear matches on; here the guarded write below is the one that changes it, so one // write covers both. data: { refundedMinor: committedAfterRelease, // The refund status through the shared close write, so a figure that really moved keeps // the status that makes it priced: nulling `refundStatus` on a row whose `refundedMinor` // is above zero is what credited the seller for money that went back to the buyer (row // 4,439). No provider marker here - this close recorded the refund itself, so no provider // was asked and none disagreed. The status is spelled here rather than spread from the // helper for the reason that file states: a spread status is a write neither refund // census can see. ...(refundClose.keepsStatus ? { refundStatus: \"refunded\", refundSettledMinor: refundClose.settledMinor } : { refundStatus: null }), // The obligations this release ends, as this arm has always ended them: the cap, the base // the cap was priced from, and the sentence. Only the status and the settled figure are // the helper's to decide. refundOwedMinor: null, refundSettledBaseMinor: null, refundNote: null, refundNotifiedAt: null, }, });",
    reason:
      "Re-read on 1 Jan for row 4,439: the release's status and settled figure now come from refundCloseWrite's answer, read on the figure this write leaves, so a row whose refund is real keeps the status that prices it and a row with no figure is cleared exactly as before. The literals stay in the statement - a spread status is a write neither refund census can see - which is why the two arms are spelled here. Releases the case's reservation when the payout is recorded: the where pins the committed figure, the marker and the holding status it read, so a second settle or a concurrent correction matches nothing.",
  },
  {
    rule: "RS1",
    file: "apps/order-service/src/utils/case-decision.ts",
    fn: "settleManualRefund",
    stmt:
      "const cleared = await tx.orders.updateMany({ where: { id: orderCase.orderId, refundStatus: \"manual_pending\", // The figures this subtraction was computed from, so two settles cannot race one // correction: a row whose committed figure or marker moved since the read is not the row // this priced. ...sameNumberAsRead(\"refundedMinor\", fresh?.refundedMinor), ...sameNumberAsRead(\"refundSettledMinor\", fresh?.refundSettledMinor), }, data: { refundStatus: \"refunded\", // The payout the ledger row above records is money that moved, and // `refundSettledMinor` is the only column that says so: the settle used to leave // it at zero and leave `refundSettledAt` empty, so an order the platform had paid // cash out on claimed nothing had come back and carried no stamp of when it did // (row 1287). Nothing read it wrongly today - every money reader asks the status // first, and a refunded row answers from `refundedMinor` - but four writers price // a base from this marker (case-decision.ts:1715, order-cancel.ts:142, // settle-pending-refund.ts:367, orders.ts:1872) and are safe only because each of // them refuses a refunded order first. This is a record gap the revenue rule masks, // not a live revenue error, and it is closed here rather than left to the order of // two checks in somebody else's code. // // The marker is raised by what moved, never assigned to the decision's figure: a // provider refund that paid part of this decision already raised it, and the // payout here is the remainder. Same write, same transaction, and the one helper // that writes these two columns (order-refund-record.ts:64). ...settledMarkerFor({ currentMarker: fresh?.refundSettledMinor, statusBefore: \"manual_pending\", amountMovedMinor: payoutMinor, committedTotalAfterMinor: reserved, now, }).data, // The reservation less the part the provider already settled, floored at the marker this // write leaves. See the block above the update for why the floor and why the subtraction // cannot exceed what the reservation added. refundedMinor: committedAfterMinor, refundOwedMinor: null, refundSettledBaseMinor: null, refundNote: null, // Which rail moved this money, and nothing about the figure. A person paid it out, so no // provider was asked to return the platform's commission; the commission is given back on // a refund either way, and the money readers price it from the kept share without reading // this stamp. What it buys is the sentence: a commission that came back on a refunded // order otherwise cannot be told apart from one nobody recorded. platformFeeKeptAt: now, }, });",
    reason:
      "Clears the hand refund once it is paid: the where pins manual_pending and the two figures the subtraction was computed from, so two settles cannot race one correction. Re-keyed on 2026-12-13: the settled-marker spread inside this data now sends `settledMarkerFor(...).data`, because whether the stamp is written is decided by whether the figure moved. That is the marker columns and nothing else - the refundStatus clause this rule is about, its where and the figures it pins are unchanged, so a zero on this write still means another settle or a correction got there first.",
  },
  {
    rule: "RS1",
    file: "apps/order-service/src/utils/case-decision.ts",
    fn: "decideCase",
    count: 2,
    stmt:
      "const cleared = await tx.orders.updateMany({ where: { id: existing.orderId, refundStatus: refundStatusRead }, data: { ...(refundClose.keepsStatus ? { refundStatus: \"refunded\", refundSettledMinor: refundClose.settledMinor, ...(refundClose.saidNoneAt ? { refundProviderSaidNoneAt: refundClose.saidNoneAt } : {}), } : { refundStatus: null }), }, });",
    reason:
      "Re-read on 1 Jan for row 4,439: the lost-chargeback un-stamp now writes refunded with the settled figure and the provider-said-none marker when the row's own figure records a refund, and null when it does not. Same where, same compare-and-set on the status this transaction read. The undo arm clears the status the decision read, so a decision taken back cannot overwrite a state that arrived after it.",
  },
  {
    rule: "RS1",
    file: "apps/order-service/src/utils/case-decision.ts",
    fn: "decideCase",
    stmt:
      "const queuedOrderWrite = await tx.orders.updateMany({ // The cancel door's own where, from the module that prices the cap, rather than a second // document written here. The status arm is `unset(\"refundStatus\")`, which matches both // shapes this collection holds: checkout writes the column as null on every order it // creates, and the orders created before that write carry it absent, where a bare null // matches neither. So this write is guarded on an order whose refund status is unset or // absent, which is what the sentence above claims and what the queue reads. // // The two figures the cap and its base were priced from go in as separate AND entries, // each pinned to the row it was read from: the provider call sits between that read and // this write, so a settlement that moved the marker in that window matches nothing // rather than queueing a stale cap for a person to pay by hand. They are separate // entries because both can be unset at once - the ordinary order that was never // refunded - and two OR clauses spread into one object would leave only the second. where: refundRecordWhere({ orderId: existing.orderId, statusAsRead: null, refundedMinor: beforeProvider?.refundedMinor ?? null, refundSettledMinor: beforeProvider?.refundSettledMinor ?? null, }), data: { refundStatus: \"manual\", // The refusal stamp goes with the state. This write puts the row into a manual // obligation of its own - a case decided the refund has to be paid by hand - and that // obligation is not the one a provider refused: the stamp, if the row still carries // one, records an earlier attempt. Left in place it pairs with this `manual` and the // buyer is told the provider refused the refund the page is describing. The kind goes // with it for the same reason and one level deeper: `providerRefusalOf` reads the kind // before the stamp, so a kind left behind here would name a refusal this write erased. refundProviderRefusedAt: null, refundRefusalKind: null, // The cap and the source beside it, in one spread, with the source spelled as a literal: // a figure written here whose source is a ternary is a finding in // `refund-owed-source-writes.spec.ts`, which is the check that caught the one this // replaces. The words in this comment do not spell the field and its value, because that // census reads the file's raw text and counts a comment as a stamp. // // The empty branch writes the three fields as nulls rather than omitting them, and that // is not tidiness: Prisma sets the fields it is given and leaves the rest alone, so an // omission on a row that already carries a cap would leave that cap standing under a // decision that priced none. A row like that exists - the clear that records a person's // own figure writes the cap and its source without touching the status // (`cases.ts:2716`), and this write's guard admits exactly that shape. ...(queued.owedMinor === null ? { refundOwedMinor: null, refundOwedSource: null, refundSettledBaseMinor: null } : { refundOwedMinor: queued.owedMinor, refundOwedSource: \"cap\", refundSettledBaseMinor: queued.baseMinor, }), refundNote: \"The refund needs a person: this order's payment method has no provider that can send it.\", }, });",
    reason:
      "Records a rail that has no provider that can send as the hand refund the queue reads, which is the shape the cancel door writes for the same rail: the where is guarded on an order carrying no refund record, so a later decision cannot replace a status another path already set, and the case keeps its own failed record of what happened to this decision.",
  },
  {
    rule: "RS1",
    file: "apps/order-service/src/controllers/order/cases.ts",
    fn: "clearUnattributedRefund",
    stmt:
      "await tx.orders.updateMany({ where: statusPromotion.where, data: { refundStatus: statusPromotion.data.refundStatus, refundOwedMinor: promotion.refundOwedMinor ?? null, refundSettledBaseMinor: promotion.refundSettledBaseMinor ?? null, refundNote: promotion.refundNote ?? null, updatedAt: now, }, });",
    reason:
      "The unattributed clear's promotion: the money this route attributed brought the order to its total, so its own status now says so. The where and the status value come from refundStatusPromotion - the clause this and a case decision's recovery must agree on - and the amount, the base and the note are this route's own, written in the same statement so the queue's row and the order's state stay one fact. The status is named here rather than spread from the descriptor on purpose: a spread status is a non-write to this census and an unprovable pair to the count guard, so the write would be watched by neither. Note what this entry is and is not: the route's subject is a different field - it clears the unattributed mark - and the refund status moves as a side effect of that clear, carrying whatever the case decided. So this is not the site that decides a refund's state, and a reader looking for who decides it should not land here.",
  },
  {
    rule: "RS1",
    file: "apps/order-service/src/utils/case-decision.ts",
    fn: "decideCase",
    stmt:
      "const promoted = await tx.orders.updateMany({ where: promotionWhere, data: { refundStatus: promotionData.refundStatus }, });",
    reason:
      "Promotes a row whose committed figure now equals the recorded total: pending stays pending because the provider still holds it, and anything else becomes refunded; the guard refuses the decided states. The clause and the value come from refundStatusPromotion, bound to locals before the call and named in the data, because both guards that watch this column read the statement - a call as the argument is an unreadable write to the count guard, and a spread status is a non-write to this census. The rule stays in one place; only the spelling is here.",
  },
  {
    rule: "RS1",
    file: "apps/order-service/src/utils/case-refund-reinstated.ts",
    fn: "repriceForClearedLoss",
    stmt:
      "await tx.orders.update({ where: { id: orderId }, data: { refundStatus: \"manual_pending\", refundOwedMinor: decisionMinor, refundOwedSource: \"person\", refundSettledBaseMinor: settledBaseMinor, refundNote: OWED_AGAIN_NOTE, refundLastAttemptAt: now, }, });",
    reason:
      "Puts a chargeback-closed hand refund back as owed after a won dispute: manual_pending with the decision's amount, the base it is measured from and the note the queue shows, which is the state the settle route will pay. Re-read on 2026-12-17, when refundOwedSource began being written in the same statement: the column this entry governs and its guard are unchanged, and the figure is the same write with its provenance added.",
  },
  {
    rule: "RS1",
    file: "apps/order-service/src/utils/chargeback-order-writes.ts",
    fn: "applyClosedDisputeWrites",
    stmt:
      "const changed = await tx.orders.updateMany({ where: { paymentIntentId: intentId, AND: [REFUND_STATE_A_DISPUTE_MUST_NOT_OVERWRITE], }, data: { refundStatus: \"disputed\", updatedAt: now }, });",
    reason:
      "A lost dispute stamps the row disputed under the clause that refuses to overwrite a state a dispute must not touch, and a win clears it through the same call's other arm.",
  },
  {
    rule: "RS1",
    file: "apps/order-service/src/utils/reconciliation-refund-write.ts",
    fn: "providerRefundWrite",
    stmt:
      "return { recordsMoney: false, where: null, // refundOwedMinor is cleared with the status, the way the three sibling // writes do it (case-decision.ts:314, orders.ts:1329, orders.ts:3539): a row // that says the money is back must not still say an amount is owed, and the // admin refund queue's display helper reads that field without the status. data: { refundStatus: REFUND_STATUS_REFUNDED, refundOwedMinor: null, refundSettledBaseMinor: null, ...settled }, };",
    reason:
      "The descriptor arm for a refund that records no money: the status still says refunded and the owed amount and base are cleared, because a row that says the money is back must not still say an amount is owed.",
  },
  {
    rule: "RS1",
    file: "apps/order-service/src/utils/reconciliation-refund-write.ts",
    fn: "providerRefundWrite",
    stmt:
      "return { recordsMoney: true, where: recorded === 0 ? { OR: [...unset(\"refundedMinor\").OR, { refundedMinor: 0 }] } : { refundedMinor: recorded }, data: { refundStatus: REFUND_STATUS_REFUNDED, // Same reason as the arm above: the money is back, so nothing is owed. refundOwedMinor: null, refundSettledBaseMinor: null, refundedMinor: refunded, ...settled, }, };",
    reason:
      "The arm that records the money: refunded with the committed figure it wrote, and the owed amount cleared with it for the same reason as the arm above.",
  },
  {
    rule: "RS1",
    file: "apps/order-service/src/utils/settle-pending-refund.ts",
    fn: "settlePendingRefund",
    stmt:
      "const written = await tx.orders.updateMany({ // The figure the movement is measured from is pinned to what this pass read. Without it a // writer that raises `refundedMinor` between the read above and this write has its figure // replaced by the absolute total, while the event appended below claims `total - the stale // read` - an overstatement, and nothing would red. The same guard the reconciliation clear // and the cancel route state with `sameNumberAsRead`. where: { id: order.id, AND: [{ refundStatus: 'pending' }, sameNumberAsRead('refundedMinor', order.refundedMinor)], }, // A person owes this money, so the order records the amount committed: a // case must not decide the same total again on top of it. data: { refundStatus: 'manual', // The hand-off writes a manual obligation of its own, and no provider refused it, so a stamp it // is not writing goes with the state it described rather than pairing with this one. What it // must not do is clear a stamp the row arrived with: that stamp is a provider's refusal, and // deleting it leaves the row reading as a plain hand-over whose reason was never recorded - the // defect this row is about, one door over. refundProviderRefusedAt: refusalStamp, // A CARRY, NOT A DECISION. This arm refused nothing, so it must not decide what the row's // refusal was - it carries the kind the row arrived with. Gating it on the stamp was a claim // this arm never read: a refused CHECK writes the kind and no stamp by design, so the gate // dropped exactly the rows whose kind was the only record of the refusal. refundRefusalKind: (order as any).refundRefusalKind ?? null, // The provider's last words, typed, and the age of them - the one fact this arm used to // leave behind in `refundNote`, which the next failed attempt overwrites. Both keys are // written on every hand-over: null is a reading too, and it says nobody asked, which is // what a row written before the columns existed says. refundProviderState: providerState, refundProviderReadAt: providerState !== null ? new Date(now) : null, // Only when the total prices a refund, which is not the same question as whether it is a // finite number: a stored negative is finite, so this arm wrote it into refundedMinor as a // negative reservation - money that went back, recorded as minus 250.00 - and a stored zero // wrote a reservation of nothing. The door asks this question with the same predicate, so the // two cannot drift apart. // An unpriced row must not acquire a commitment from the order total on hand-off. ...(committedFigureMinor !== null ? { refundedMinor: committedFigureMinor } : {}), // Why the queue row exists, written with the status that puts it there - or no cap at all, // with the base cleared beside it, when there is no figure to write. // The sweep priced this cap from the row; a row with no figure records no source either. refundOwedMinor: capRecorded ? owedMinor : null, ...(capRecorded ? { refundOwedSource: \"cap\" } : {}), // The marker this cap is measured from, written with it. refundSettledBaseMinor: capRecorded ? Math.max(0, Math.round(Number(order.refundSettledMinor ?? 0))) : null, // The provider's own last words when there are any: a queue row with a // blank reason is worse than no queue. refundNote: !capRecorded ? 'The refund could not be confirmed for more than a day, and this order has no figure that can be priced from its total, so the amount has to be priced from the payment record before it is settled.' : cash ? 'The cash refund was not handed over within a day, so a person has to hand it back and record it.' : refusalStamp ? // The row arrived carrying a refusal, so the sentence that says why it is here is that // refusal's own note. \"Nobody could confirm it for more than a day\" is false here: the // provider answered, plainly, and nothing was going to ask again. (order.refundNote ?? PROVIDER_REFUSED_REFUND_NOTE) : order.refundNote ? `The refund could not be confirmed for more than a day. ${order.refundNote}` : 'The refund could not be confirmed with the payment provider for more than a day, so a person has to settle it.', }, });",
    reason:
      "The job's hand-off: a pending row the provider will not settle becomes manual with the amount a person owes and the base it is measured from, so a case cannot decide the same total again on top of it. Re-read on 2026-12-16, when this data block changed and the statement above it moved: the figures are now written only when they can be priced, because a cap computed from a total that does not price is not a figure a queue can show or a settle can send. The shape is an overflow, not a NaN: orderTotalMinor multiplies by a hundred, so a total above 1.7976931348623157e306 is Infinity, and a stored NaN total never loads at all - Prisma refuses the row's conversion before any field reaches this code, so no arm here receives one. The shapes a row can actually carry are a stored zero, a stored negative and that overflow, and all three fail the same `> 0` test; re-read on 2026-12-17 when the three fixtures that drove a NaN through a mock were changed to a stored negative, so the arm is held by a shape the database can produce. The cap and its base are one decision and are written or cleared together - that is the same decision this entry was written about, made once and now made conditionally; refundedMinor is the second figure, written only when the total reads, for the same reason. It is still one writer: refundStatus 'manual' on a pending row is written here and nowhere else. Re-read again on 2026-12-17, when both figures in this write stopped asking whether the total is finite and started asking whether it prices a refund (isSendableRefundMinor): a stored negative is finite, so this write recorded it as a negative committed figure - money that went back, recorded as minus 250.00 - and a stored zero recorded a reservation of nothing. The status this entry governs, 'manual' on a pending row, is unchanged and still written here and nowhere else; the two figures beside it are now written only when they price something, and the provenance literal landed beside them is unchanged by this cut. Re-read on 2026-12-17, when refundOwedSource began being written in the same statement: the column this entry governs and its guard are unchanged, and the figure is the same write with its provenance added. Re-read on 2026-12-18, when the cap and its base stopped being written for a row that records no figure at all: `owedMinor` on such a row is the total less what settled, which is an invented figure every later reader then prices as measured, so the two are written only when the row records a figure - a cap above zero, or a commitment in refundedMinor. The immediate refusal below covers the same unpriced row before day one. The day-old hand-off may copy a priced remainder into the cap, but preserves a smaller existing commitment and writes neither a cap nor a commitment when both are missing. Re-read on 2026-12-21: this arm was briefly widened to the owed-and-unread row and narrowed back, because its clock is updatedAt and on that row the timestamp was set by the cancellation rather than by an attempt - it handed a day-old row to a person with the provider never asked, and recorded the whole cap as a hand payout on a pass whose note said the refund could not be confirmed. It is pinned to `pending` alone, and a null row that misses here falls through to the attempt claim rather than returning skipped, so the row is not left selected and refused for ever.Re-read on 2026-12-23, when this write stopped clearing the refusal stamp: it carried `refundProviderRefusedAt: null` with the sentence that no provider refused this hand-off, and that was true of the arm and false of the row. A row the provider refused sits at `pending` until this clock runs out, so the row this write most often receives is the refused one - and clearing its stamp deleted the only record that the provider had answered, which is why the queue then said nobody could confirm a refund the provider had refused in writing. It now carries the stamp the row arrived with (read through `refusalStampOf`) and its note prefers the row's own, falling back to the refusal sentence. The status, its guard and the figures are unchanged; the stamp is no longer written as null here, so this entry no longer claims to be a clearing writer. Re-read on 2026-12-29, when the hand-over began recording the provider's last reading beside the status it writes: `refundProviderState` and `refundProviderReadAt`, from the same pass's `refundStateAtProvider` answer that used to reach this row only inside `refundNote`. The status, its guard and the figures are unchanged - the two keys land beside them, written only when a provider was actually asked, and the row's own comment says why a reading is not a state.",
  },
  {
    rule: "RS1",
    file: "apps/order-service/src/utils/settle-pending-refund.ts",
    fn: "settlePendingRefund",
    stmt:
      "const marked = await db.orders.updateMany({ where: { id: order.id, // The figure is pinned to what this pass read, for the same reason as the day-old // hand-over and the nothing-to-refund arm: the status list beside it says which states // may move, not that the row still holds the figure this pass priced. A row whose // `refundedMinor` moved between the read and this write keeps its status and is looked // at again on the next pass with a fresh read, rather than being marked `manual` from a // stale figure. AND: [refundableFrom('pending', 'unverified'), sameNumberAsRead('refundedMinor', order.refundedMinor)], }, data: { refundStatus: 'manual', // The stamp this row earns, written with the state it explains: every reader pairs the two // (`providerRefusedRefund`), so the buyer's sentence and the operator's line can name the refusal // instead of the generic hand-over words. refundProviderRefusedAt: new Date(now), // A refused CHECK, and the column says so: nothing was sent, and a reader that needs to know // which refusal this is cannot learn it from a stamp both refusals write. refundRefusalKind: 'refused_check', refundNote: PROVIDER_UNREADABLE_REFUND_NOTE, }, });",
    reason:
      "The refusal a row that records no figure gets: pending or unverified becomes manual with a sentence that leaves it queued until a price is recorded, instead of being sent at the order total. It writes the same status the day-old hand-off writes, on the same two statuses, and the compare-and-set on that status is what keeps it from claiming a row another writer moved - a miss reports a skip. Re-read on 2026-12-18, the day it was written. Re-keyed on 2026-12-21 because the where changed shape and not meaning: it now takes the owed-and-unread row as well - a cap and no status, which the sweep selects - through refundableFrom, and the null origin is a second arm of the same predicate. Inside an AND because unset answers an OR of its own, and a second top-level OR key is replaced rather than merged.Re-read on 2026-12-23, when this arm stopped clearing the refusal stamp: the row it writes is the one the provider refused, and nulling the column there deleted the reason the buyer's refusal sentence is derived from. It now carries the stamp the row arrived with (read through `refusalStampOf`) and prepends the row's own refusal note to its own sentence, because both facts are why the row is in the queue. The status, its guard and the cap are unchanged. Re-read on 2026-12-23, when the where gained `sameNumberAsRead('refundedMinor', order.refundedMinor)` for the same reason as the arm above: on a row that records no figure the pin resolves to `unset('refundedMinor')`, which is an OR over explicit null and absent, so an unpriced row still matches and is still moved - a bare `{ refundedMinor: null }` would have refused every one of them.",
  },
  {
    rule: "RS1",
    file: "apps/order-service/src/utils/settle-pending-refund.ts",
    fn: "settlePendingRefund",
    stmt:
      "const markedUnpriced = await db.orders.updateMany({ where: { id: order.id, // The figure is pinned to what this pass read, for the same reason as the day-old // hand-over and the nothing-to-refund arm: the status list beside it says which states // may move, not that the row still holds the figure this pass priced. A row whose // `refundedMinor` moved between the read and this write keeps its status and is looked // at again on the next pass with a fresh read, rather than being marked `manual` from a // stale figure. AND: [refundableFrom('pending', 'unverified'), sameNumberAsRead('refundedMinor', order.refundedMinor)], }, data: { refundStatus: 'manual', // The stamp this row arrived with, carried rather than cleared. This arm refused nothing, and // writing null here was a claim about the row's history the pass never read; with `manual` // beside it, the stamp is what the buyer's refusal sentence is derived from. refundProviderRefusedAt: refusalStamp, // And the kind it arrived with, carried for the same reason: the stamp is written by a refused // send and by a refused check alike, so a row that keeps its stamp and loses its kind reads as a // refused SEND - the check's sentence on this arm's note above would then be unreachable, and the // buyer told a request was refused that this pass never made. The other two hand-over arms in // this file carry it the same way; this one did not, which RS5 in // `scripts/check-refund-status-one-writer.js` found on its first run. refundRefusalKind: (order as any).refundRefusalKind ?? null, refundNote: refusalStamp ? 'The payment provider refused this refund permanently, and the order records no figure a refund can be priced from, so nothing was sent: record the amount before it is settled.' : unpricedNote, }, });",
    reason:
      "The same hand-off for a row the job cannot settle: pending or unverified becomes manual, with the committed figure recorded for a cash order no provider will refund. The price gate holds out unpriced rows. On the commitment-only arm this write leaves the recorded commitment untouched instead of reassigning it from the earlier read. Re-read on 2026-12-17, when refundOwedSource began being written in the same statement: the column this entry governs and its guard are unchanged, and the figure is the same write with its provenance added. Re-read on 2026-12-17, when refundOwedSource began being written in the same statement: the column this entry governs and its guard are unchanged, and the figure is the same write with its provenance added. Re-read on 2026-12-21, when the four unpriceable-total guards landed: the commitment this write carries is now written only when the total prices a figure - `Number.isFinite(orderTotalMinor(order.total))` joins the `cash && price.kind === \"cap\"` condition - so an unpriceable total no longer stores NaN in the column a later decision reads as money. The status and the note still land, the row still moves, and a person is still told to hand the cash back; what is withheld is the cap, not the decision. Re-keyed on 2026-12-21 because the where changed shape and not meaning: it now takes the owed-and-unread row as well - a cap and no status, which the sweep selects - through refundableFrom, and the null origin is a second arm of the same predicate. Inside an AND because unset answers an OR of its own, and a second top-level OR key is replaced rather than merged.Re-read on 2026-12-23, when this arm stopped clearing the refusal stamp: same row, same clear, same reason - the stamp describes a refusal this arm did not make, and the buyer's refusal sentence is derived from it with `manual` beside it. It now carries the stamp the row arrived with (read through `refusalStampOf`) and prepends the row's own refusal note to its own sentence. The status, its guard and the figures are unchanged; only the note is now built in a const above the write instead of inline, so the prepend is one expression rather than two copies.",
  },
  {
    rule: "RS1",
    file: "apps/order-service/src/utils/settle-pending-refund.ts",
    fn: "settlePendingRefund",
    stmt:
      "const written = await tx.orders.updateMany({ // Pinned for the same reason as the day-old arm: the movement is measured from this read, // so the write must refuse if the column moved since. where: { id: order.id, AND: [refundableFrom('pending', 'unverified'), sameNumberAsRead('refundedMinor', order.refundedMinor)], }, data: { refundStatus: 'manual', // The stamp the row arrived with, carried rather than cleared: a cash hand-back or a // nothing-to-refund answer is not a refusal this arm made, and nulling the column was a // claim about the row's history the pass never read. With `manual` beside it, the stamp is // what the buyer's refusal sentence is derived from. refundProviderRefusedAt: refusalStamp, // A CARRY, NOT A DECISION. This arm refused nothing, so it must not decide what the row's // refusal was - it carries the kind the row arrived with. Gating it on the stamp was a claim // this arm never read: a refused CHECK writes the kind and no stamp by design, so the gate // dropped exactly the rows whose kind was the only record of the refusal. refundRefusalKind: (order as any).refundRefusalKind ?? null, // The figure, when the total prices one. A commitment already on the row is NOT preserved // here, and that is the code's intent rather than an oversight: a cash order with nothing // to refund at the provider owes the whole total at the door, so a smaller commitment is // raised to it. What is withheld is only the figure on a row whose total cannot price one - // an unpriceable total would store NaN in the column a later decision reads as money. The // status and the note below still land, so the row moves and a person is told to hand the // cash back; what is withheld is the cap, not the decision. ...(manualFigureMinor !== null ? { refundedMinor: manualFigureMinor } : {}), ...(cash ? { // Priced by this sweep from the row, not chosen by a person. refundOwedMinor: owedMinor, refundOwedSource: \"cap\", refundSettledBaseMinor: Math.max(0, Math.round(Number(order.refundSettledMinor ?? 0))), } : {}), refundNote: refusalHere ? PROVIDER_REFUSED_REFUND_NOTE : manualNothingToRefundNote, }, });",
    reason:
      "The arm that answers a refusal: a row the provider refused becomes `manual` with the stamp and a note naming the refusal, in one compare-and-set write on the statuses the row can be sitting in. It answers the same question the cancel door answers (orders.ts:9540-9595) and sets the same three fields: the status, the stamp and the note. It does not set the cap, and that is deliberate rather than an omission: the door has the cancel's own arithmetic to write `refundOwedMinor` and its base from, and this pass has no new figure to add, so whatever cap the row carried stays as it was. The cut is that the door and the sweep used to leave a refused refund in two different statuses, and only one of them was a row a person could find. The stamp is written here rather than cleared because the refusal is this arm's own answer, and it is what `providerRefusedRefund` reads to give the buyer the refusal sentence instead of the generic hand-over words. A miss reports a skip and writes nothing, so a row another writer moved is not claimed. Re-read on 2026-12-23, when the where gained `sameNumberAsRead('refundedMinor', order.refundedMinor)`: the status list beside it says which states may move, not that the row still holds the figure this pass priced, and this arm was one of the two in the file whose only guard the list was. A row whose figure moved between the read and the write now keeps its status and is read again on the next pass; a refusal costs that pass, not the refund. Written on 2026-12-23; the writer count for `refundStatus \"manual\"` goes from seven to eight with it, and the stamp census reads eight of eight deciding the stamp in the same write. Re-read on 2026-12-28, when this arm's note stopped borrowing the send refusal's sentence: the write is the same compare-and-set on the same two statuses with the same stamp, and what moved is which constant its `refundNote` names - `PROVIDER_UNREADABLE_REFUND_NOTE`, because the provider's own record could not be read and nothing was sent, where the send refusal's note would claim a request this arm never made. A zero still means the row was not at either status this pass read, so another writer decided it first.",
  },
  {
    rule: "RS1",
    file: "apps/order-service/src/utils/order-refund-record.ts",
    fn: "refundUnverifiedTransition",
    stmt:
      "export const refundUnverifiedTransition = ( orderId: string, discriminator: string, amountMinor: number | null, at = new Date(), ) => ({ data: { refundStatus: \"unverified\", refundNote: UNVERIFIED_REFUND_NOTE }, event: { orderId, kind: \"refund_unverified\", actorType: \"system\", discriminator, position: \"rowVersion\", at, data: { amountMinor }, } as const, });",
    reason:
      "Writes only unverified with the provider-unreadable note. The sweep uses the descriptor on a guarded pending transition. A paid-order close uses it only after a send error without a provider refusal marker and under its own close claim. Neither use writes a refund figure; the dated refund_unverified event lands in the same transaction as the status so the sweep can date escalation.",
  },
  {
    rule: "RS1",
    file: "apps/order-service/src/utils/order-refund-record.ts",
    fn: "recordRefundObligation",
    stmt:
      "const written = await db.orders.updateMany({ where: { id: order.id, status: order.status, AND: [ { // No status at all, or any status the record that follows the send would still price. // `notIn` alone does not match an absent field on Mongo, so the two absent arms are // written out rather than implied. OR: [ { refundStatus: null }, { refundStatus: { isSet: false } }, { refundStatus: { notIn: REFUND_SETTLED_ELSEWHERE } }, ], }, ], }, // The record, except for the figure where the row already carries one. // // `refundRecord(false, total)` assigns `refundedMinor` the order's whole total. On a row that // recorded a part refund, or a committed figure with no status, that restates a partial refund // as a complete one - measured on a scratch row: it ended with `refundedMinor: 50000` beside // `refundOwedMinor: 50000`, saying at once that the whole order had gone back and that 500.00 // was still owed. The status is still written, because the window this record exists to close // is the cancel door's and that reads the status; the figures are the case's or the person's // and this write has no business pricing them. data: { ...(REFUND_RECORD_FIGURES.some((field) => Number((order as any)[field] ?? 0) > 0) ? { refundStatus: \"pending\" } : refundRecord(false, order.total)), refundWriterId: identity, updatedAt: new Date(), }, });",
    reason:
      "The refund obligation written before the send, and the reason its record has two arms. It marks the row pending so a buyer's cancel cannot close the order as one nothing was paid on while the money is on its way back. What it must not do is price a row that already carries a figure: its record is `refundRecord(false, total)`, which assigns `refundedMinor` the order's whole total, and on a row carrying a part refund or a committed figure that restates a partial refund as a complete one - measured on a scratch row, which ended with `refundedMinor: 50000` beside `refundOwedMinor: 50000`. So the figure is written only where the read saw none, and a row that carries one gets the status and the identity alone. The status is still written because the window this record exists to close is the cancel door's, and that reads the status. This statement became walkable at the same time - the status-only arm is a literal, where the old single spread was one of the unresolved patch-builders - which is why the census found a site here it could not read before.",
  },
  {
    rule: "RS1",
    file: "apps/order-service/src/utils/settle-pending-refund.ts",
    fn: "settlePendingRefund",
    stmt:
      "const marked = await db.orders.updateMany({ where: { id: order.id, refundStatus: 'pending' }, data: { refundStatus: 'manual', refundProviderRefusedAt: new Date(now), // The send was made and refused, the only refusal this arm records. refundRefusalKind: 'refused_send', refundNote: PROVIDER_REFUSED_REFUND_NOTE, }, });",
    reason:
      "The sweep's catch, answering a throw. A throw the provider marked as a refusal is an answer: nothing moved, a retry cannot change it, and the row is a hand refund, so it becomes `manual` with the stamp that says which answer it was and the refusal note - the same three fields the closes write for the same event (orders.ts:6699-6708, :9891-9892) and the same ones the day-old hand-off writes when it receives a refused row. It is pinned to `pending` alone, so a row another writer moved keeps its state and a miss reports a skip rather than claiming it. It does not write a cap: this pass has no new figure, and whatever cap the row carried stays. Written on 2026-12-26; the writer count for `refundStatus \"manual\"` goes from eight to nine with it, and the stamp census reads nine of nine deciding the stamp in the same write.",
  },
];

// ---------------------------------------------------------------------------
// Reading a file
// ---------------------------------------------------------------------------

function walkFiles(dir, out) {
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    const next = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === "node_modules" || entry.name === "dist" || entry.name === "fixtures") continue;
      walkFiles(next, out);
    } else if (SOURCE_FILE.test(entry.name) && !TEST_FILE.test(entry.name)) {
      out.push(next);
    }
  }
  return out;
}

const calleeName = (call) => {
  const expression = call.expression;
  if (ts.isPropertyAccessExpression(expression)) return expression.name.text;
  if (ts.isIdentifier(expression)) return expression.text;
  return "";
};

// The model a write call targets: `tx.orders.updateMany` -> "orders", `orders.update` ->
// "orders", `prisma.order_cases.update` -> "order_cases". The rule is scoped to one model,
// so this is what decides whether a write is in scope at all.
const calleeModel = (call) => {
  const expression = call.expression;
  if (!ts.isPropertyAccessExpression(expression)) return "";
  const receiver = expression.expression;
  if (ts.isPropertyAccessExpression(receiver)) return receiver.name.text;
  if (ts.isIdentifier(receiver)) return receiver.text;
  return "";
};

const propKey = (node) =>
  ts.isIdentifier(node.name) ? node.name.text : ts.isStringLiteral(node.name) ? node.name.text : "";

function enclosingFnName(node) {
  let current = node.parent;
  while (current) {
    if (ts.isFunctionDeclaration(current) && current.name) return current.name.text;
    if (ts.isVariableDeclaration(current) && ts.isIdentifier(current.name)) {
      const init = current.initializer;
      if (init && (ts.isArrowFunction(init) || ts.isFunctionExpression(init))) return current.name.text;
    }
    if (ts.isMethodDeclaration(current) && current.name && ts.isIdentifier(current.name)) {
      return current.name.text;
    }
    current = current.parent;
  }
  return "<module>";
}

function enclosingStatement(node) {
  let current = node;
  while (current && !ts.isStatement(current)) current = current.parent;
  return current;
}

// The identifier an object literal is bound to, when it is bound to one in this file.
function boundName(prop) {
  let current = prop.parent;
  while (current) {
    if (ts.isVariableDeclaration(current) && ts.isIdentifier(current.name)) return current.name.text;
    if (ts.isCallExpression(current) || ts.isStatement(current)) return null;
    current = current.parent;
  }
  return null;
}

const unwrap = (node) => {
  let current = node;
  while (
    current &&
    (ts.isParenthesizedExpression(current) || ts.isAsExpression(current) || ts.isSatisfiesExpression?.(current))
  ) {
    current = current.expression;
  }
  return current;
};

// Is this property inside an object an arrow function returns as its body?
function returnedFromArrow(prop) {
  let literal = prop;
  while (literal && !ts.isObjectLiteralExpression(literal)) literal = literal.parent;
  if (!literal) return false;
  let up = literal.parent;
  while (up && (ts.isParenthesizedExpression(up) || ts.isAsExpression(up))) up = up.parent;
  return Boolean(up && ts.isArrowFunction(up) && unwrap(up.body) === literal);
}

// Is this property inside an expression that a function returns, and does that make it a
// write or only a view?
//
// A returned literal carrying the column under a `data` key is a write descriptor: the
// caller performs the write and this function decides it, which is providerRefundWrite's
// shape. A returned object that spreads a row is a view of that row (settledViewOf), a
// returned where clause is a query (disputeStampSweepWhere), and a returned result object
// that copies a value off a row is a report (releaseRefundedMinor). None of those write,
// and a rule that flagged them would be a rule people learn to work around.
// The callee that takes a named builder, remembered so the report names where the literal goes.
const callbackCallees = new WeakMap();

function returnedVerdict(prop, source) {
  // The outermost object literal the property sits in, found by climbing until a statement
  // or a call stops the climb. A property inside a call's argument is not returned even when
  // the call's own result is (`return tx.orders.updateMany({ data: ... })`), which is the
  // shape that would otherwise be misread as a write descriptor.
  let outer = null;
  let node = prop.parent;
  while (node && !ts.isStatement(node) && !ts.isCallExpression(node)) {
    if (ts.isObjectLiteralExpression(node)) outer = node;
    node = node.parent;
  }
  if (!outer) return null;
  let parent = outer.parent;
  // Through the wrappers an expression can sit under: parentheses, a cast, and the arm of
  // a conditional - a view built as `condition ? { ...row, refundStatus } : row` is still
  // returned, and calling it a write descriptor would be the noise that weakens the rule.
  while (
    parent &&
    (ts.isParenthesizedExpression(parent) ||
      ts.isAsExpression(parent) ||
      ts.isSatisfiesExpression?.(parent) ||
      ts.isConditionalExpression(parent))
  ) {
    parent = parent.parent;
  }
  // An arrow's concise body can wrap the literal in a conditional, so the test is whether
  // the body CONTAINS this literal rather than whether it is exactly it.
  let inArrowBody = false;
  if (parent && ts.isArrowFunction(parent)) {
    const body = unwrap(parent.body);
    let walk = outer;
    while (walk) {
      if (walk === body) {
        inArrowBody = true;
        break;
      }
      walk = walk.parent;
    }
  }
  const returnedAs = Boolean(parent && ts.isReturnStatement(parent)) || inArrowBody;
  if (!returnedAs) return null;
  // A literal returned by a function the caller hands to a CALL is not a view. A view is read by
  // the caller that built it; this object is handed to a callee, and what the callee does with it
  // decides whether the column is written. `recordRefundOnOrder`'s callers pass
  // `(figures) => ({ refundStatus, ... })` and that function builds the write's `data` from it, so
  // the column does land - through a parameter this statement-level walk cannot follow. It is
  // reported as unwalked (CALLBACK_WRITES_UNRESOLVED) rather than excused as a view, because
  // excusing it is what made "0 unlisted" a statement about the statements the walk happened to
  // read.
  const ownerFn = (() => {
    let up = outer.parent;
    while (up && !ts.isFunctionLike(up)) up = up.parent;
    return up ?? null;
  })();
  if (ownerFn && ts.isCallExpression(ownerFn.parent) && ownerFn.parent.arguments.some((arg) => unwrap(arg) === ownerFn)) {
    // A collection helper returns a collection or a verdict, so a literal carrying the column
    // inside one is an element of a query or a report - the same out-of-scope shape the returned
    // view above is. `refundStateAllowsCancelWhere`'s `.map` builds OR arms and the repair script's
    // `.map` builds a report row; neither writes. Everything else a callback is handed to is a
    // callee that may build a write from it, which is `recordRefundOnOrder`'s shape.
    if (COLLECTION_CALLEES.has(calleeName(ownerFn.parent))) {
      // A collection helper hands back a collection or a verdict, so a literal carrying the column
      // inside one is an element of a query or a report - the OR arms `cancel-refusal.ts` builds
      // and the report row the repair script builds. The exception is a literal that is itself a
      // write descriptor: `rows.map((row) => ({ where: { id: row.id }, data: { refundStatus:
      // "refunded" } }))` followed by `updateMany(projection)` is a bulk rewrite of the allow-listed
      // sites, and excusing it because a `map` produced it would be the same clean count over an
      // unexamined population this row exists to stop.
      return carriesDescriptorKey(outer) ? "callback into a call" : "returned view or query";
    }
    return "callback into a call";
  }
  // The same shape one indirection out: a builder defined in this file and handed to a call by
  // name. `orders.ts` passes its `refundRecord` builder straight to `recordRefundOnOrder`, which
  // builds the write's `data` from the literal it returns - the column lands in a write, and the
  // statement that carries the literal names no write at all.
  if (ownerFn && passedToACallByName(source, functionNameOf(ownerFn))) {
    callbackCallees.set(prop, passedToACallByName(source, functionNameOf(ownerFn)));
    return "callback into a call";
  }
  let viaKey = false;
  let current = prop.parent;
  while (current && current !== outer) {
    if (ts.isPropertyAssignment(current) && current !== prop && WRITE_KEYS.has(propKey(current))) viaKey = true;
    current = current.parent;
  }
  return viaKey ? "returned write descriptor" : "returned view or query";
}

// The name a function is defined under, when it is defined here under one.
function functionNameOf(fnNode) {
  if (!fnNode) return "";
  if (ts.isFunctionDeclaration(fnNode) && fnNode.name) return fnNode.name.text;
  const parent = fnNode.parent;
  if (parent && ts.isVariableDeclaration(parent) && ts.isIdentifier(parent.name)) return parent.name.text;
  if (parent && ts.isPropertyAssignment(parent)) return propKey(parent);
  return "";
}

// Is this function handed to a call by NAME - `recordRefundOnOrder(id, figures, refundRecord)`?
// The inline arrow and the named builder are the same shape to the callee: it calls the function
// and builds the write's `data` from what comes back. Calls that only collect a result (map and
// its family) are not writes and are skipped here for the same reason they are skipped above.
function passedToACallByName(source, name) {
  if (!name) return "";
  let found = "";
  const visit = (node) => {
    if (found) return;
    if (
      ts.isCallExpression(node) &&
      !COLLECTION_CALLEES.has(calleeName(node)) &&
      node.arguments.some((arg) => {
        const value = unwrap(arg);
        return Boolean(value && ts.isIdentifier(value) && value.text === name);
      })
    ) {
      found = calleeName(node);
      return;
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return found;
}

// Does this property assignment write the column where it stands?
function inlineWrite(prop) {
  let current = prop.parent;
  let viaKey = null;
  while (current) {
    if (ts.isCallExpression(current)) {
      const name = calleeName(current);
      if (!WRITE_CALLEES.has(name) || !viaKey) return null;
      // In scope only for the model the rule names. A write through order_cases is a
      // different column that shares the name, and it is out of scope by the rule.
      if (calleeModel(current) !== MODEL) return null;
      return `${name} via ${viaKey}`;
    }
    if (ts.isPropertyAssignment(current) && current !== prop && WRITE_KEYS.has(propKey(current))) {
      viaKey = propKey(current);
    }
    current = current.parent;
  }
  return null;
}

// Does a write call on the scoped model in this file carry `name` as its data, directly
// or spread? An object built first and written second is how the reinstatement arm writes
// its claim, and the decision is in the object literal while the write is a few lines down.
function reachesWrite(source, name) {
  let hit = null;
  const visit = (node) => {
    if (hit) return;
    if (ts.isCallExpression(node) && WRITE_CALLEES.has(calleeName(node)) && calleeModel(node) === MODEL) {
      for (const arg of node.arguments) {
        if (!ts.isObjectLiteralExpression(arg)) continue;
        for (const prop of arg.properties) {
          if (!(ts.isPropertyAssignment(prop) && WRITE_KEYS.has(propKey(prop)))) continue;
          const value = unwrap(prop.initializer);
          if (ts.isIdentifier(value) && value.text === name) {
            hit = `${calleeName(node)} via ${propKey(prop)}`;
            return;
          }
          if (ts.isObjectLiteralExpression(value)) {
            for (const inner of value.properties) {
              if (ts.isSpreadAssignment(inner) && ts.isIdentifier(inner.expression) && inner.expression.text === name) {
                hit = `${calleeName(node)} via ${propKey(prop)} spread`;
                return;
              }
            }
          }
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return hit;
}

// The string a property assignment writes, when the source can name one. A literal is the
// case this rule is about; an identifier is followed to a `const` in the same file because the
// shape that hides a word from a scan is `const settled = "manual_settled"` two lines above the
// write, and that is one file's worth of resolution rather than the cross-file resolver this
// check does not have. Anything else - a conditional, a call, a member access - answers null:
// the rule refuses a word it can read, and does not guess at one it cannot.
function constStringLiteral(source, name) {
  let found = null;
  const visit = (node) => {
    if (found !== null) return;
    if (
      ts.isVariableDeclaration(node) &&
      ts.isIdentifier(node.name) &&
      node.name.text === name &&
      node.initializer &&
      ts.isStringLiteral(unwrap(node.initializer))
    ) {
      found = unwrap(node.initializer).text;
      return;
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return found;
}

function literalValue(prop, source) {
  const value = unwrap(prop.initializer);
  if (!value) return null;
  if (ts.isStringLiteral(value) || ts.isNoSubstitutionTemplateLiteral(value)) return value.text;
  if (ts.isIdentifier(value)) return constStringLiteral(source, value.text);
  return null;
}

// The arms a value expression can take, when the file says: a literal, or both arms of a
// conditional. This is a set, not a guess - the rule refuses a word the expression CAN write
// and never decides which arm runs.
function wordsOf(value) {
  if (!value) return null;
  if (ts.isStringLiteral(value) || ts.isNoSubstitutionTemplateLiteral(value)) return [value.text];
  if (ts.isConditionalExpression(value)) {
    const whenTrue = wordsOf(unwrap(value.whenTrue));
    const whenFalse = wordsOf(unwrap(value.whenFalse));
    return whenTrue && whenFalse ? Array.from(new Set([...whenTrue, ...whenFalse])) : null;
  }
  return null;
}

// The words a same-file descriptor can put on the column. `refundStatusPromotion` returns
// `{ where, data: { refundStatus: input.pending ? "pending" : "refunded" } }`, and three
// writers reach that one descriptor - two of them through `.data.refundStatus` on a local.
// Without following it the rule reads a green over all three, which is the shape a single
// point that fans out always has: it looks like four gaps and it is one.
function wordsInReturnedObject(node) {
  let words = null;
  const visit = (current) => {
    if (words !== null) return;
    if (ts.isPropertyAssignment(current) && propKey(current) === FIELD) {
      words = wordsOf(unwrap(current.initializer));
      return;
    }
    ts.forEachChild(current, visit);
  };
  visit(node);
  return words;
}

function descriptorWords(source, fnName) {
  let words = null;
  const visit = (node) => {
    if (words !== null) return;
    let name = null;
    let body = null;
    if (ts.isFunctionDeclaration(node) && node.name && node.body) {
      name = node.name.text;
      body = node.body;
    } else if (
      ts.isVariableDeclaration(node) &&
      ts.isIdentifier(node.name) &&
      node.initializer &&
      (ts.isArrowFunction(node.initializer) || ts.isFunctionExpression(node.initializer))
    ) {
      name = node.name.text;
      body = node.initializer.body;
    }
    if (name === fnName) {
      words = wordsInReturnedObject(body);
      return;
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return words;
}

// The function a same-file `const x = fn(...)` was built from, which is what a descriptor
// handed to a write looks like at the call site.
function constInitialisedByCall(source, name) {
  let callee = null;
  const visit = (node) => {
    if (callee !== null) return;
    if (
      ts.isVariableDeclaration(node) &&
      node.initializer &&
      ts.isCallExpression(node.initializer) &&
      ts.isIdentifier(node.initializer.expression)
    ) {
      // `const promotion = refundStatusPromotion(...)` and
      // `const { data: promotionData } = refundStatusPromotion(...)` are the same hand-off,
      // and the destructured one is the shape case-decision.ts uses.
      const binds =
        (ts.isIdentifier(node.name) && node.name.text === name) ||
        (ts.isObjectBindingPattern(node.name) &&
          node.name.elements.some(
            (element) =>
              ts.isBindingElement(element) &&
              ts.isIdentifier(element.name) &&
              element.name.text === name &&
              (element.propertyName === undefined ||
                (ts.isIdentifier(element.propertyName) && element.propertyName.text === "data"))
          ));
      if (binds) {
        callee = node.initializer.expression.text;
        return;
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return callee;
}

const rootIdentifier = (expression) => {
  let current = expression;
  while (current && ts.isPropertyAccessExpression(current)) current = current.expression;
  return current && ts.isIdentifier(current) ? current.text : null;
};

// Every word this property can put on the column, and the descriptor it came through when it
// came through one. Anything the file cannot name answers null: the rule refuses a word it can
// read and does not guess at one it cannot.
function resolvedWords(prop, source, options = {}) {
  const value = unwrap(prop.initializer);
  if (!value) return { words: null };
  const direct = wordsOf(value);
  if (direct) return { words: direct };
  if (ts.isIdentifier(value)) {
    const literal = constStringLiteral(source, value.text);
    if (literal !== null) return { words: [literal] };
    const callee = constInitialisedByCall(source, value.text);
    if (callee) {
      const words = descriptorWords(source, callee) ?? importedDescriptorWords(callee, options);
      if (words) return { words, via: callee };
    }
    return { words: null };
  }
  if (ts.isPropertyAccessExpression(value) && value.name.text === FIELD) {
    const root = rootIdentifier(value.expression);
    const callee = root ? constInitialisedByCall(source, root) : null;
    if (callee) {
      const words = descriptorWords(source, callee) ?? importedDescriptorWords(callee, options);
      if (words) return { words, via: callee };
    }
  }
  return { words: null };
}

// A descriptor imported from another file is the same single point fanning out, one hop
// further away: `refundStatusPromotion` lives in order-refund-record.ts and two of its three
// callers import it. The hop is one import, resolved by name from the importing file, and it
// is the only cross-file read this check does - a chain of them would be a module graph, and a
// module graph in a source scan is a second compiler.
function importedDescriptorWords(callee, options) {
  if (!options.resolveImport) return null;
  const imported = options.resolveImport(callee);
  if (!imported) return null;
  return descriptorWords(ts.createSourceFile(imported.file, imported.text, ts.ScriptTarget.Latest, true), callee);
}

function scanFile(file, text, options = {}) {
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
  const findings = [];
  const ignored = [];
  const spreads = [];
  const callbackWrites = [];
  // RS5 own population: a write that sets or clears the stamp without touching the status.
  const stampWrites = [];
  // A `data` object carrying a patch-builder spread and not naming the column: the statement says
  // nothing about `refundStatus` and this walk cannot see inside the builder, so it is counted and
  // printed rather than resolved. Deliberately not scoped to a recognised write call: four of the
  // five sites reach the collection through `withOrderEvent(prisma, event, writeSpec)`, a callee
  // this census does not know, so a scoped count would have found none of them.
  const noteSpread = (prop) => {
    if (!WRITE_KEYS.has(propKey(prop))) return;
    const value = unwrap(prop.initializer);
    if (!value || !ts.isObjectLiteralExpression(value)) return;
    if (value.properties.some((inner) => ts.isPropertyAssignment(inner) && propKey(inner) === FIELD)) return;
    // The builder, wherever the spread puts it: a call, a name bound to one, or either arm of a
    // conditional - `...(refunded ? settledRefundRecord(...) : refundRecord(...))` is how three read.
    const builderOf = (expression) => {
      const node = unwrap(expression);
      if (!node) return null;
      if (ts.isCallExpression(node)) return calleeName(node);
      if (ts.isIdentifier(node)) return constInitialisedByCall(source, node.text);
      if (ts.isConditionalExpression(node)) return builderOf(node.whenTrue) ?? builderOf(node.whenFalse);
      return null;
    };
    for (const inner of value.properties) {
      if (!ts.isSpreadAssignment(inner)) continue;
      const builder = builderOf(inner.expression);
      if (!builder || !SPREAD_PATCH_BUILDERS.has(builder)) continue;
      spreads.push({
        file,
        fn: enclosingFnName(prop),
        line: source.getLineAndCharacterOfPosition(inner.getStart()).line + 1,
        builder,
      });
    }
  };
  const visit = (node) => {
    if (ts.isPropertyAssignment(node)) noteSpread(node);
    // A shorthand property is the same column with the value left to the identifier's name:
    // `return { refundStatus, ... }` in the cancel route's record builder. This walk read only
    // PropertyAssignment, so the builder that puts the column on every cancelled row was invisible
    // to it - the second of the two sites this census was blind to. Only the returned-literal
    // verdicts are computed for it: a shorthand has no initializer, so the statement-level shapes
    // have nothing to read.
    if (ts.isShorthandPropertyAssignment(node) && node.name.text === FIELD) {
      const howShorthand = returnedVerdict(node, source);
      if (howShorthand === "callback into a call") {
        const ownerFn = (() => {
          let up = node.parent;
          while (up && !ts.isFunctionLike(up)) up = up.parent;
          return up ?? null;
        })();
        const call = ownerFn && ts.isCallExpression(ownerFn.parent) ? ownerFn.parent : null;
        callbackWrites.push({
          file,
          fn: enclosingFnName(node),
          line: source.getLineAndCharacterOfPosition(node.getStart()).line + 1,
          callee: call ? calleeName(call) : callbackCallees.get(node) ?? functionNameOf(ownerFn),
        });
      } else if (howShorthand === "returned view or query") {
        ignored.push({ file, fn: enclosingFnName(node), line: source.getLineAndCharacterOfPosition(node.getStart()).line + 1 });
      }
    }
    if (ts.isPropertyAssignment(node) && propKey(node) === FIELD) {
      const value = node.initializer;
      const isSelect = value && value.kind === ts.SyntaxKind.TrueKeyword;
      if (!isSelect) {
        let how = returnedVerdict(node, source);
        // A callback handed to a call is neither a view nor a statement this walk can follow:
        // counted and printed, and a strict run fails when the count moves.
        if (how === "callback into a call") {
          const ownerFn = (() => {
            let up = node.parent;
            while (up && !ts.isFunctionLike(up)) up = up.parent;
            return up ?? null;
          })();
          const call = ownerFn && ts.isCallExpression(ownerFn.parent) ? ownerFn.parent : null;
          callbackWrites.push({
            file,
            fn: enclosingFnName(node),
            line: source.getLineAndCharacterOfPosition(node.getStart()).line + 1,
            callee: call ? calleeName(call) : callbackCallees.get(node) ?? "",
          });
          how = null;
        }
        // A returned view, query or result is not a write: recorded as such and not
        // reported, so the count of ignored shapes is visible without being a finding.
        if (how === "returned view or query") {
          ignored.push({ file, fn: enclosingFnName(node), line: source.getLineAndCharacterOfPosition(node.getStart()).line + 1 });
          how = null;
        }
        if (!how) how = inlineWrite(node);
        if (!how) {
          const name = boundName(node);
          if (name) how = reachesWrite(source, name);
        }
        if (how) {
          const statement = enclosingStatement(node);
          findings.push({
            rule: RULE,
            file,
            fn: enclosingFnName(node),
            stmt: normalise(statement ? statement.getText(source) : node.getText(source)),
            line: source.getLineAndCharacterOfPosition(node.getStart()).line + 1,
            how,
            // The words this write can put on the column, and the descriptor they came
            // through when they came through one. RS2 reads them; RS1 ignores them, and
            // carrying them on the finding is what keeps one walk serving both.
            value: (() => {
              const resolved = resolvedWords(node, source, options);
              return resolved.words && resolved.words.length === 1 ? resolved.words[0] : null;
            })(),
            words: resolvedWords(node, source, options).words,
            via: resolvedWords(node, source, options).via ?? null,
          });
        }
      }
    }
    // RS5's own population. Everything above records a finding only for a property named
    // `refundStatus`, so a write that sets or clears the STAMP without touching the status was
    // invisible to every rule - including RS5, whose whole subject is that write. The reviewer
    // demonstrated it: a bare `data: { refundProviderRefusedAt: null }` appended to
    // settle-pending-refund.ts left `--strict` at 0, which is a guard that cannot see the shape it
    // exists for. So the same write test runs for the stamp, and its findings feed RS5 alone: they
    // are not RS1 findings, they do not join the allow-list, and the refundStatus counts are unmoved.
    if (ts.isPropertyAssignment(node) && propKey(node) === STAMP_FIELD) {
      const value = node.initializer;
      const isSelect = value && value.kind === ts.SyntaxKind.TrueKeyword;
      if (!isSelect) {
        let how = returnedVerdict(node, source);
        // A returned view or query is not a write, the same call the rule above makes.
        if (how === "returned view or query") how = null;
        if (!how) how = inlineWrite(node);
        if (!how) {
          const name = boundName(node);
          if (name) how = reachesWrite(source, name);
        }
        if (how) {
          const statement = enclosingStatement(node);
          stampWrites.push({
            rule: PAIR_RULE,
            file,
            fn: enclosingFnName(node),
            stmt: normalise(statement ? statement.getText(source) : node.getText(source)),
            line: source.getLineAndCharacterOfPosition(node.getStart()).line + 1,
            how,
          });
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return { findings, ignored, spreads, callbackWrites, stampWrites };
}

// ---------------------------------------------------------------------------
// Scanning and reporting
// ---------------------------------------------------------------------------

// `realTree` is the caller's statement that this scan is the repository itself, not a fixture. It
// used to be inferred as `rootDir === "."`, which is a fact about a path string: a spec that scanned
// the real repository by its absolute path got `realTree: false`, so the spread arm below never ran
// and the case stayed green while the command line red. The flag is passed now, and the CLI passes
// true because that is what it scans.
function scan({ rootDir = ".", roots = DEFAULT_ROOTS, allow = ALLOW, realTree = false } = {}) {
  const files = [];
  for (const root of roots) {
    const full = path.join(rootDir, root);
    if (fs.existsSync(full)) walkFiles(full, files);
  }
  const findings = [];
  const ignored = [];
  const spreads = [];
  const callbackWrites = [];
  const stampWrites = [];
  for (const file of files.sort()) {
    const text = fs.readFileSync(file, "utf8");
    if (!text.includes(FIELD) && !text.includes(STAMP_FIELD)) continue;
    const scanned = scanFile(path.relative(rootDir, file), text, { resolveImport: importResolver(file, text) });
    for (const finding of scanned.findings) findings.push(finding);
    for (const shape of scanned.ignored) ignored.push(shape);
    for (const spread of scanned.spreads ?? []) spreads.push(spread);
    for (const callback of scanned.callbackWrites ?? []) callbackWrites.push(callback);
    for (const stamp of scanned.stampWrites ?? []) stampWrites.push(stamp);
  }

  const problems = [];
  const matched = new Map();
  for (const finding of findings) {
    const entry = allow.find((candidate) => candidate.file === finding.file && candidate.fn === finding.fn && candidate.stmt === finding.stmt);
    if (!entry) continue;
    matched.set(entry, (matched.get(entry) || 0) + 1);
    finding.allow = entry;
  }
  for (const entry of allow) {
    const hits = matched.get(entry) || 0;
    // One entry covers one statement. `count` is how an entry states that the same
    // statement legitimately occurs more than once in one function - the two arms of a
    // close that each clear a refund - so a third occurrence is still a finding and a
    // new write is never absorbed by an entry that already exists.
    const expected = entry.count ?? 1;
    if (hits === 0) {
      problems.push(
        `entry for ${entry.file} in ${entry.fn} matches no write. The statement it names has changed, or the write has gone: re-read the site and update the entry. Nothing about this is silent.`
      );
    } else if (hits !== expected) {
      problems.push(
        `${hits} writes in ${entry.file} in ${entry.fn} match one entry that declares ${expected}. An entry covers one statement, so another write there needs its own argument - and a second write to this column is the defect this check exists to find.`
      );
    }
  }
  // RS3, over the same walk: a write whose words can put `manual` on the column, and whose
  // statement never names the stamp. Read from the finding's own resolved words rather than from
  // the text, so a value that arrives through a descriptor is counted and a comment that spells
  // the word is not.
  const stampFindings = findings
    .filter((finding) => (finding.words ?? []).includes(MANUAL_WORD) && !finding.stmt.includes(STAMP_FIELD))
    .map((finding) => ({
      rule: STAMP_RULE,
      file: finding.file,
      fn: finding.fn,
      stmt: finding.stmt,
      line: finding.line,
      how: finding.how,
    }));
  // RS4, over the same walk and scoped to the door that can receive both refusals: a `manual` write
  // there whose statement never names the kind. Same source as RS3 - the finding's resolved words,
  // not the text - so a comment that spells the word does not satisfy it.
  const kindFindings = findings
    .filter(
      (finding) =>
        finding.fn === KIND_FN &&
        (finding.words ?? []).includes(MANUAL_WORD) &&
        !finding.stmt.includes(KIND_FIELD),
    )
    .map((finding) => ({
      rule: KIND_RULE,
      file: finding.file,
      fn: finding.fn,
      stmt: finding.stmt,
      line: finding.line,
      how: finding.how,
    }));
  // RS5, over the same walk: a statement that names the stamp and not the kind. Both are write
  // statements - the stamp only appears in a write or a select, and a select is not a finding - so
  // the test is the pair, not the direction of the value.
  // Both populations: the statements the status walk recorded, and the ones only a stamp write
  // reaches. Deduped by site, because a write that touches both columns is recorded by each walk.
  const seenStampSites = new Set();
  const pairFindings = [...findings, ...stampWrites]
    .filter((finding) => {
      if (!finding.stmt.includes(STAMP_FIELD) || finding.stmt.includes(KIND_FIELD)) return false;
      const site = `${finding.file}:${finding.line}`;
      if (seenStampSites.has(site)) return false;
      seenStampSites.add(site);
      return true;
    })
    .map((finding) => ({
      rule: PAIR_RULE,
      file: finding.file,
      fn: finding.fn,
      stmt: finding.stmt,
      line: finding.line,
      how: finding.how,
    }));
  // Whether this walk covered the tree itself or a fixture of it. The spread count is a statement
  // about the real tree - the number recorded beside SPREAD_PATCH_BUILDERS names its sites - so a
  // scan of a fixture reports its own count without being held to that baseline.
  return { findings, allow, problems, ignored, spreads, callbackWrites, stampFindings, kindFindings, pairFindings, realTree, files: files.length };
}

// Resolve an imported binding to the file that declares it, one hop, by the specifier the
// importing file writes. Extensions are tried in the order TypeScript resolves them.
const SOURCE_EXTENSIONS = [".ts", ".tsx", ".js", ".mjs", ".cjs", "/index.ts", "/index.tsx"];

function importResolver(realFile, text) {
  return (name) => {
    const spec = importSourceFor(text, name);
    if (!spec || !spec.startsWith(".")) return null;
    const base = path.resolve(path.dirname(realFile), spec);
    for (const extension of SOURCE_EXTENSIONS) {
      const candidate = base + extension;
      if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
        return { file: candidate, text: fs.readFileSync(candidate, "utf8") };
      }
    }
    return null;
  };
}

function importSourceFor(text, name) {
  const source = ts.createSourceFile("imports.ts", text, ts.ScriptTarget.Latest, true);
  let spec = null;
  const visit = (node) => {
    if (spec) return;
    if (
      ts.isImportDeclaration(node) &&
      node.importClause &&
      node.importClause.namedBindings &&
      ts.isNamedImports(node.importClause.namedBindings)
    ) {
      for (const element of node.importClause.namedBindings.elements) {
        const imported = element.propertyName ? element.propertyName.text : element.name.text;
        if (imported === name) {
          spec = node.moduleSpecifier.text;
          return;
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return spec;
}

// Every write of this column in the tree, with the word it writes. `read` is the positive
// control: it is the number of writes the walk actually resolved to this column, so a scan
// that resolved nothing cannot pass by finding no forbidden value in it. A rule that reports
// only problems is a rule that a rename can switch off silently.
function scanForbiddenWord({ rootDir = ".", roots = DEFAULT_ROOTS } = {}) {
  const files = [];
  for (const root of roots) {
    const full = path.join(rootDir, root);
    if (fs.existsSync(full)) walkFiles(full, files);
  }
  const writes = [];
  for (const file of files.sort()) {
    const text = fs.readFileSync(file, "utf8");
    // The same pre-filter the RS1 walk uses, and for the same reason: a file that never names
    // the column cannot write it. Filtering on the word instead would be cheaper and would
    // make `read` a count of the files that mention it, which is the opposite of a control.
    if (!text.includes(FIELD) && !text.includes(STAMP_FIELD)) continue;
    const scanned = scanFile(path.relative(rootDir, file), text, { resolveImport: importResolver(file, text) });
    for (const finding of scanned.findings) writes.push(finding);
  }
  return {
    rule: WORD_RULE,
    word: CASE_ONLY_WORD,
    read: writes.length,
    findings: writes.filter((finding) => (finding.words ?? []).includes(CASE_ONLY_WORD)),
  };
}

function report(result, { strict = false, json = false } = {}) {
  const unlisted = result.findings.filter((finding) => !finding.allow);
  const stampFindings = result.stampFindings ?? [];
  const kindFindings = result.kindFindings ?? [];
  const pairFindings = result.pairFindings ?? [];
  const listed = result.findings.filter((finding) => finding.allow);
  const spreads = result.spreads ?? [];
  if (json) {
    console.log(JSON.stringify({ found: result.findings.length, allowListed: listed.length, unlisted: unlisted.length, ignored: result.ignored ?? [], spreads, spreadBaseline: SPREAD_PATCHES_UNRESOLVED, problems: result.problems, stampFindings, findings: result.findings }, null, 2));
  } else {
    for (const finding of result.findings) {
      const where = `${finding.file}:${finding.line} in ${finding.fn} (${finding.how})`;
      if (finding.allow) {
        console.log(`  allow-listed  ${where}`);
      } else {
        console.log(`  UNLISTED      ${where}`);
        console.log(`      ${finding.stmt.slice(0, 200)}`);
      }
    }
    for (const finding of stampFindings) {
      console.log(`  UNSTAMPED  ${finding.file}:${finding.line} in ${finding.fn} (${finding.how}) writes refundStatus "manual" and does not decide ${STAMP_FIELD}`);
      console.log(`      ${finding.stmt.slice(0, 200)}`);
    }
    for (const finding of kindFindings) {
      console.log(`  UNKINDED   ${finding.file}:${finding.line} in ${finding.fn} (${finding.how}) writes refundStatus "manual" on the cancel door and does not decide ${KIND_FIELD}`);
      console.log(`      ${finding.stmt.slice(0, 200)}`);
    }
    for (const finding of pairFindings) {
      console.log(`  UNPAIRED   ${finding.file}:${finding.line} in ${finding.fn} (${finding.how}) writes ${STAMP_FIELD} and does not decide ${KIND_FIELD} in the same statement`);
      console.log(`      ${finding.stmt.slice(0, 200)}`);
    }
    if (result.findings.length) {
      const manual = result.findings.filter((finding) => (finding.words ?? []).includes(MANUAL_WORD)).length;
      console.log(
        `refundStatus "manual" writes: ${manual} found, ${manual - stampFindings.length} decide the refusal stamp in the same write`
      );
    }
    for (const problem of result.problems) console.log(`  PROBLEM  ${problem}`);
    console.log(
      `orders.refundStatus writes: ${result.findings.length} found, ${listed.length} allow-listed, ${unlisted.length} unlisted`
    );
    // The shapes the rule decided are not writes. Printed as a count rather than as
    // findings: a reader can see the rule looked at them and said no, and a test can hold
    // the number, without the run looking like it has nineteen problems.
    if (result.ignored?.length) {
      console.log(
        `not writes (out of scope by the rule): ${result.ignored.length} returned view, query or result`
      );
    }
    // The scope, printed on every run. The line above is a count over the statements this walk
    // read; it says nothing about the ones it could not, and a clean number over an unwalked
    // population is the defect this file exists to find. So the unwalked population is a number
    // here too, and the strict run fails when it moves.
    console.log(
      // Whether this was the repository or a fixture, and how many files it read. The spread arm
      // below is gated on `realTree`, and a reader - or a case - could not see that fact anywhere:
      // a run whose rootDir was not "." scanned a tree that is not this one, kept the strict gate
      // silent, and printed the same shape of line. The scope says which tree it walked, so the
      // absence of the gate is visible rather than inferred from an argument nobody printed.
      `scope: ${result.realTree ? "real tree" : "not the real tree"}, ${result.files} file(s) read, ` +
        `${result.findings.length} statement(s) walked, ${spreads.length} spread patch(es) unresolved` +
        (spreads.length
          ? ` - a data object carrying a patch-builder spread, which this census does not walk inside`
          : "")
    );
    for (const spread of spreads) {
      console.log(`  unwalked  ${spread.file}:${spread.line} in ${spread.fn} (...${spread.builder}(...))`);
    }
    const callbacks = result.callbackWrites ?? [];
    console.log(
      `refundStatus writes handed to a call as a callback: ${callbacks.length} found, ${CALLBACK_WRITES_UNRESOLVED} recorded` +
        (callbacks.length
          ? ` - the callee builds the write's data from this literal, and a statement-level walk cannot follow it`
          : "")
    );
    for (const callback of callbacks) {
      console.log(
        `  unwalked  ${callback.file}:${callback.line} in ${callback.fn} (returned to ${callback.callee || "a call"} as its callback)`
      );
    }
  }
  if (result.problems.length) return 1;
  if (strict && unlisted.length) return 1;
  // RS3 is a finding at any run, not only under --strict: an unstamped `manual` write prints a
  // refusal nobody made, which is the defect this rule exists for rather than a house style.
  if (stampFindings.length) return 1;
  // RS4 for the same reason: a `manual` write on the cancel door that leaves the kind undecided is a
  // row a reader has to guess the refusal from, which is the defect the column was added for.
  if (kindFindings.length) return 1;
  // RS5 for the same reason: the kind is read before the stamp, so a stamp write that leaves the
  // kind alone is a refusal that outlives the write which erased it.
  if (pairFindings.length) return 1;
  // A spread that arrived or went away is a change to what this census can see, and the number it
  // printed a moment ago is the only thing that would have said so. Read the site, then move the
  // recorded count - the same hand-off the allow-list entries ask for.
  // Only a scan can answer this: a caller that hands in its own result object has no spread count,
  // and reading that absence as "zero unwalked spreads" would fail every such caller for a fact it
  // never measured. The scan always sets it, including when it is empty.
  // The same hand-off for the callback shape: a callback that arrives or goes away is a change to
  // what this census can see, and the count it printed a moment ago is the only thing that says so.
  if (strict && result.realTree === true && (result.callbackWrites ?? []).length !== CALLBACK_WRITES_UNRESOLVED) {
    console.log(
      `  PROBLEM  ${(result.callbackWrites ?? []).length} callback write(s) unresolved against ${CALLBACK_WRITES_UNRESOLVED} recorded. ` +
        `Read the site(s) above and update CALLBACK_WRITES_UNRESOLVED: a callback that lands the column in a write this census ` +
        `cannot follow is a write of orders.refundStatus it did not check, and the count is the only place that is said.`
    );
    return 1;
  }
  if (strict && result.realTree === true && spreads.length !== SPREAD_PATCHES_UNRESOLVED) {
    console.log(
      `  PROBLEM  ${spreads.length} spread patch(es) unresolved against ${SPREAD_PATCHES_UNRESOLVED} recorded. ` +
        `Read the site(s) above and update SPREAD_PATCHES_UNRESOLVED: a spread this census cannot walk is a ` +
        `write of orders.refundStatus it did not check, and the count is the only place that is said.`
    );
    return 1;
  }
  return 0;
}

module.exports = {
  scan,
  scanFile,
  report,
  scanForbiddenWord,
  ALLOW,
  // The roots the CLI walks, exported so the spec that scans the real tree walks the same three
  // directories rather than a copy of the list that can drift from them.
  DEFAULT_ROOTS,
  FIELD,
  RULE,
  WORD_RULE,
  STAMP_RULE,
  KIND_RULE,
  PAIR_RULE,
  STAMP_FIELD,
  CASE_ONLY_WORD,
  MODEL,
  WRITE_CALLEES,
  WRITE_KEYS,
};

if (require.main === module) {
  const argv = process.argv.slice(2);
  const result = scan({ realTree: true });
  process.exit(report(result, { strict: argv.includes("--strict"), json: argv.includes("--json") }));
}
