#!/usr/bin/env node
// Every write of the committed refund figure this census can see is a known write, and every routed
// site says what it priced from.
//
// `orders.refundedMinor` is money COMMITTED to a refund: it rises when a decision or a payout
// reserves an amount, and it falls when a reservation comes back off. `refunded-minor-write.ts` is
// the one place it is meant to be written, and its header enumerates the sites that do not go
// through it and why each one cannot. That list is prose, which means a reader re-verifies it by
// hand and a fifteenth writer appears without anyone deciding it should - the same failure the
// refund-status census (`check-refund-status-one-writer.js`) exists to stop for its column, and the
// reason this file is shaped like that one.
//
// Three doors. Two are the ones the cut that built the writer opened; the third is this census's
// own, added when a door wrote the column and told the log nothing:
//
//   RM1  a write of the column outside the writer. Every property assignment named
//        `refundedMinor` that sits under a data-shaped key of a write call on the `orders` model,
//        is bound to a variable that reaches such a call in the same file, is returned as a write
//        descriptor, or is the patch a callback hands to a helper that spreads it into such a
//        write. Each is allow-listed with the reason it is not routed; a new one is a finding.
//
//   RM2  a routed site that does not state what it priced from. `writeRefundedMinor` requires
//        `expectMinor`: the figure the caller's arithmetic was priced from, pinned as a conjunct of
//        the same claim, with `null` the form a site with no figure states. There is one form now;
//        the opt-out beside it was removed from the writer's type because it let a site write the
//        column claiming nothing at all. The type makes the argument mandatory for a TypeScript
//        caller and nothing else looks at it - a site can state a figure that is not the one its
//        `where` carried and the write still lands - so every call site is read here, and one with
//        no `expectMinor` at all is a finding.
//
//   RM3  an allow-listed write that does not say what it does with the movement. The column can be
//        written without the log hearing about it - that was the dispute door's defect, and no
//        shape of census that only watched the column could see it - so every entry declares one of
//        three things: it appends a movement (and which kind), it is a primitive whose callers
//        append (and which callers), or it is a correction that must not append (and why). The
//        third is the one that has to be easy: putting a drifted column back to what the ledger says
//        moves no money, and an append there would tell the fold money moved when none did.
//
//        A `callers` entry carries two claims, and they are separate on purpose. `callers` is the
//        set of functions that call the primitive, read by name the way RM2 reads its claims and
//        checked in both directions - an unnamed call site is a finding, and a named one with no
//        call site is a dead entry. `appendsAt` is the set of functions where the movement is
//        actually logged, because a descriptor can travel a frame or two before it is written:
//        `recordRefundedMinor`'s `withRefundedMinor` performs the write and appends nothing, and the
//        movement for that path is logged by the two functions that call it. The two lists are not
//        a mapping and this check does not pretend they are; what it proves is that every consumer
//        is named and every named append site appends.
//
//        For the primitives whose call decides whether money moved (`MONEY_PRIMITIVES`), a `callers`
//        entry also carries `money`: one entry per CALL SITE, keyed `path:function#ordinal` - the
//        call's place among that function's calls to the primitive, resolved to its line at scan time
//        - because one function can call the primitive twice and pass a different `moneyMoved` each
//        time. Each pair says which way that call went - `moves: true`, `false`, "status" when the
//        kind follows the status, or "caller" when the call passes its own parameter and the decision
//        is at that function's callers - and the kinds it claims, each of which must be logged. An
//        append proves the log heard the write; the pairing proves it heard the right thing - a site
//        that moved money without a `refund_settled` leaves the fold behind the column, and a
//        settlement for a write that moved nothing tells the fold money came back that did not. A
//        function can log two facts and only one of them is this write's, so a pair MAY carry `other`
//        with a reason: the reason is required rather than a flag (a string of at least 40
//        characters, checked), because it is the sentence that says which append is which, and a bare
//        flag would let a settlement hide behind it. The escape is available and no entry uses it
//        today - the one that did was deleted with the declaration it excused - and it stays because
//        removing a validation arm is its own change with its own cases.
//
//        The pairing runs for the entries whose function is in `MONEY_PRIMITIVES`, and for no others:
//        the gate is `MONEY_PRIMITIVES.has(entry.fn)`, and the set holds `recordRefundedMinor` alone.
//        So `refundRecord`, `providerRefundWrite` and `writeRefundedMinor` declare `callers` and are
//        not paired - a `money` array on any of them would be read by nothing. That is deliberate
//        rather than an oversight: pairing them would need a kind claim from a function that has
//        none to compare, because `releaseRefundedMinor` appends through `recordRefundMovementIn`
//        with the kind inside the helper, so the pairing would have to accept an empty list - the
//        shape that lets a real mismatch through. One entry paired honestly beats four paired by
//        weakening what the pairing means. Widening the gate is a decision for whoever adds the
//        second primitive, and it is the reason the set is a list rather than a condition.
//
//        `DESCRIPTOR_WRITERS` - `providerRefundWrite`, `recordRefundedMinor` and the writer itself -
//        gates two other directions: the dead-entry check, and the undeclared call-site direction,
//        because the walk collects a call site only for a callee in the set. An entry whose function
//        is outside that set is therefore exempt from both, which means an unnamed call site at its
//        function is not a finding either. That is a gap in this rule rather than a licence to
//        declare anything, and it is filed as its own row.
//
// What it cannot see, stated rather than left to be discovered:
//  - a patch built in one file and spread into a write in another, which needs a resolver this
//    check does not have. `recordRefundOnOrder` in orders.ts is the one helper this walks into, by
//    name, because two sites hand it a callback that returns the patch and the decision to write is
//    in that callback; a second helper of that shape is a site this census would miss, which is why
//    the helper set is a list and not a pattern. The shape is live in this tree at two statements,
//    both spreading `providerRefundWrite`'s descriptor into their own `data`:
//    `utils/order-expiry-decision.ts:947` (its data built at :756 from the descriptor at :737) and
//    `controllers/order/reconciliation.ts:336` in `clearReconciliation` (descriptor at :237). The
//    column reaches both through a spread of a property rather than an assignment, so neither is
//    among the fourteen below and neither can be: they are named here, and deliberately not
//    allow-listed, because an entry is a claim this walk checks and it cannot reach these.
//  - a write through a helper that takes the field and builds the data object itself: the
//    assignment is in the helper, which this reads, but the decision to write is not visible here.
//  - an aliased model handle (`const o = prisma.orders; o.update({ data: { refundedMinor } })`),
//    which resolves to "o" rather than "orders" and is skipped. Nothing does that today.
//  - computed keys, which no site uses.
//  - an append made by a helper of a name RM3's list does not carry, and an append made inside a
//    callee of a declared caller: RM3 reads the declared function's own body, so a caller that
//    hands the movement to another function to log is a caller it will read as appending nothing.
//    A declaration is the claim; the helper list is what the claim is checked against, and both are
//    in this file so that widening either is a visible edit rather than a smarter pattern.
//  - a call site reached through an alias, a property of an object, `.call`/`.apply`, or a reference
//    passed as a value: the caller walk reads call expressions by name, the same way RM2 does, so a
//    descriptor consumed that way is a caller this walk does not enumerate and cannot require.
//  - the value itself. This says where the column may be written and what a routed site claims; a
//    wrong figure at an allowed site is the writer's own refusal and the money guard's business.
//
// What an entry is keyed on is the statement's TEXT, not the movement it declares. A comment edited
// inside a statement changes the key and makes its entry dead, so the edit costs a full re-paste of
// the normalised statement even though nothing about the money changed. That is the price of a key
// that cannot drift silently, and it is paid deliberately.
//
// When this fires: read the site, decide whether the write belongs to a path that should have one,
// and either route it through the writer or add an entry naming the file, the enclosing function,
// the whole normalised statement and why that write is the right one there. An entry that matches
// no write is a problem on every run, because the statement it names has changed or the write has
// gone: re-read the site and update the entry. Nothing about this is silent.
//
// A run that walks nothing exits 1 rather than passing on an empty set: a rename, a broken root or
// a pre-filter that stopped matching would otherwise be a green over a population it never read.
//
// Advisory by default; --strict exits 1 on an unlisted write or an unstated claim. Run from the
// repo root:
//   node scripts/check-refunded-minor-writes.js [--strict] [--json]

const fs = require("fs");
const path = require("path");
const ts = require("typescript");
const { normalise } = require("./count-guard-check");

const RULE = "RM1";
const DECLARATION_RULE = "RM3";
const CLAIM_RULE = "RM2";
const FIELD = "refundedMinor";
const WRITER = "writeRefundedMinor";
const CLAIM_KEYS = ["expectMinor"];
// The model this rule is scoped to. `order_cases` carries no such column, and the scope is stated
// so that a future column of the same name on another model is out of scope by the rule rather than
// by an entry.
const MODEL = "orders";
const DEFAULT_ROOTS = ["apps", "packages", "scripts"];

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

// A helper that takes a patch builder as an argument and spreads what it returns into a `data`
// object on the scoped model. `recordRefundOnOrder(orderId, claim, builder)` builds its where from
// `refundRecordWhere` and its data from the builder's return, so the decision to write the column is
// in the caller's callback while the write is in the helper - the shape a statement walk cannot see
// on its own. One name, because a pattern here would be a resolver by another spelling.
const PATCH_HELPERS = new Set(["recordRefundOnOrder"]);

// RM3. The helpers that put a movement in the order's log. A list rather than a pattern, for the same
// reason PATCH_HELPERS is one: a helper of another name is an append this walk cannot follow, and the
// file says so above rather than guessing at it.
const APPEND_HELPERS = new Set([
  "recordOrderEvent",
  "recordOrderEventOnly",
  "recordOrderEventIn",
  "recordRefundMovementIn",
  "appendRefundSettledForLanding",
  "appendRefundSettledIn",
]);

// The kinds a refund movement is logged under. The log's union in packages/utils/order-state.ts
// holds nine `refund_*` kinds and this set names six of them, so it EXCLUDES three rather than
// reading the union: `refund_attributed`, `refund_unattributed` and `refund_record_refused` carry a
// mark or a refusal rather than money, and an append of one of those is not a movement. They are
// left out on purpose - a site that appends one with `appends: true` would otherwise red falsely,
// because the declaration it makes is about money and the event is about a marker. A `kind` outside
// the union entirely is another event's business: this rule is about the refund column, not about
// every entry the order's log can carry.
const MOVEMENT_KINDS = new Set([
  "refund_committed",
  "refund_released",
  "refund_settled",
  "refund_unsettled",
  "refund_failed",
  "refund_unverified",
]);

// The functions that answer a descriptor or a patch instead of writing the column themselves: the
// append belongs to whoever consumes them, so their entries declare callers and this is the name
// list the call-site walk reads. The writer is here because it is the one primitive every routed
// site goes through, and its own statement writes the column.
const DESCRIPTOR_WRITERS = new Set(["providerRefundWrite", "recordRefundedMinor", WRITER]);

// The primitives whose call decides whether money moved, so their `callers` entries must also say,
// per append site, which way the write went and which kind the caller logs. One name today; a list
// rather than a condition on the function name, so adding the second is a visible edit.
//
// The callers half runs for any entry that declares `callers`. The pairing inside it runs only for a
// function named in `MONEY_PRIMITIVES`, so a second primitive is added to that list for the pairing
// and to `DESCRIPTOR_WRITERS` for the two directions that read it - the dead-entry check, and the
// undeclared call-site direction, because the walk collects a call site only for a callee in the set.
// A name in neither list is unpaired and exempt from both, which means an unnamed call site at its
// function is not a finding either. The two lists are not one list by accident: a name in
// `DESCRIPTOR_WRITERS` alone would be silently unpaired, and a `money` array on its entry would be
// read by nothing.
//
// The comparison is against the union of kinds the function appends, not against each arm: a site
// that loses a kind reds, and a function whose two arms are swapped - the settlement arm logging
// `refund_committed` and the reservation arm `refund_settled` - stays green with the same pairings,
// measured. Pairing per arm is a row of its own, not something this check claims.
const MONEY_PRIMITIVES = new Set(["recordRefundedMinor"]);

// Every statement in the tree that writes the column, with the reason it is not routed. Keyed on the
// file, the enclosing function and the whole normalised statement, one entry per occurrence, so an
// edit to any of them makes its entry dead and a second write inside one of these functions is a
// finding rather than something an entry covers. The writer's own statement is here too: it is the
// one place, and a census that exempted it by file name would stop reading the file it is about.
const ALLOW = [
  {
    file: "apps/order-service/src/controllers/order/orders.ts",
    fn: "createOrder",
    // It allocates money a provider already moved and appends on the same write: committed for a
    // hand refund, settled for one the provider paid. A third kind would be a claim this entry has
    // not read, and the run would say so.
    appends: ["refund_committed", "refund_settled"],
    stmt: "const written = await tx.orders.updateMany({ where: { id: allocation.orderId, // Each question carries its own OR, so they are joined rather than written as // sibling keys: the figure the plan was built from, whether this row is another // writer's to close (row 888), and the marker this write increments. A sibling // key would let one OR overwrite the other, which is the shape row 2589 fixed. AND: [ figureWhere, ...(movesTheFigure ? [notOwnedByAnotherWriter(REFUND_FIGURE_OWNED_BY_ANOTHER_WRITER)] : []), markerPin, ], // The claim, on the ids this allocation placed and the provider says moved: // an id already counted or already failed cannot be counted again, which is // what makes a redelivered charge.refunded write nothing. // Prisma's list filters have no `not`, so the refusal is a top-level NOT: // an id already counted, or already reported failed, cannot be counted again. // No id clause: the claim is decided above, from the row this event just read. }, data: { // The figure, and only on the allocation that adds one: a write that adds // nothing is here for the marker alone, because its figure already holds // this money and re-stating it is an increment of zero under a guard that // has to keep matching. ...(allocation.addedMinor > 0 ? { refundedMinor: allocation.targetMinor } : {}), // This branch records a refund the provider has already paid back, so what it // records as settled is settled by definition. The marker rides the same // guarded write as the figure, from the values the plan was built from: the // money this write moved, never the target, so a partial after a partial adds // rather than replacing. ...markerWrite.data, updatedAt: new Date(), }, });",
    reason:
      "A raise that also writes the settled marker: `markerWrite.data` rides this same statement, and the writer refuses a `data` that names `refundSettledMinor` by name (`data_names_the_marker`), because one statement through it cannot both set the figure and move the marker by an amount of its own. The marker is `settledMarkerFor`'s, computed from the row this route read.",
  },
  {
    file: "apps/order-service/src/controllers/order/orders.ts",
    fn: "write",
    // The dispute door, split by arm. `manual` is money a person still owes, and this write is the
    // whole statement for it: the builder appends `refund_committed` in the `manual` window. The
    // `refunded` arm appends nothing here - its figure, its marker and its `refund_settled` entry
    // are `raiseRefundedMinorToTotal`'s statement in the same transaction, and that function has its
    // own entry below, which is why this one claims one kind and not two.
    appends: ["refund_committed"],
    stmt: "const write = (client?: Pick<typeof prisma, \"orders\">, figure: number | null = totalMinorForRecord) => recordRefundOnOrder( orderId, { refundedMinor: order.refundedMinor, refundSettledMinor: (order as any).refundSettledMinor }, ({ refundedMinor, refundSettledMinor }) => ({ refundStatus: refundOutcome, // The provider's last reading, written with the status it explains. A `manual` row // from this door and one from the sweep now answer the same question the same way: // whether the provider may still send the money. Null is a reading too - it says // nobody asked - so both keys are always here, and the arm that holds a reason rather // than a reading writes nulls. refundProviderState: refundProviderStateWritten, refundProviderReadAt: refundProviderStateWritten !== null ? new Date() : null, // The figure, and the same omission the cancel route makes (`cancelOrder`'s record // builder, in this file): a row a case decision has already committed past its total // holds the money the provider actually paid, and restating the figure from the total // would cut that down - the seller's net revenue then reading higher than the money // that went back. Above the total there is nothing left to commit, and the status, the // cap and the base still land. What that means for the queue depends on the arm this // callback serves: `refundOutcome` is \"refunded\" or \"manual\" here, and only \"manual\" is // one of `REFUND_QUEUE_LISTED_STATUSES`, so a hand refund is still listed and a // refunded row's own status is not a listed one - other arms may still reach such a // row, and this write claims nothing about them. Refusing instead would fail a // delivery dispute the admin has already decided. // The figure this arm writes, or none when the raise below writes it: a row a case // decision has already committed past its total keeps that figure either way. ...(figure === null || refundedMinor > totalMinorForRecord ? {} : { refundedMinor: figure }), refundNote: refundOutcome === \"manual\" ? refundMessage || \"The payment provider did not send this refund.\" : null, // The same fact as the note above, in the form a reader can act on: the note // is prose, and the buyer's failure sentence could only be chosen from a // case's refundStatus, so this door's refusal reached nobody. The write records // the attempt this door is making: a stamp means it was refused, a null means it // was not, and nothing here says the field is cleared elsewhere (see the column's // comment in prisma/schema.prisma). The kind is written in the same breath, and it is // a send on both arms that matter: the only refusal this route records arrives as a // throw from the send (`refundRefusedByProvider`), so the row says `refused_send` when // it was refused and null - not \"left alone\" - when this attempt was not, which is // what keeps a refusal an earlier attempt recorded from outliving this write. refundProviderRefusedAt: refundRefusedByProvider ? new Date() : null, // WHICH refusal, and the two arms this route can reach. A send it made and the provider // refused is `refused_send`. A provider that would not let the refund state be read - // `provider-unreadable-permanent`, the pre-flight `refunds.list` answering in a way // asking again cannot change - is `refused_check`: nothing was sent, so no stamp, and // the kind is the only column that records it. The sweep and the cancel door already // write that value for the same answer; this door wrote neither, so its row reached the // queue with no note and the operator with no caveat. refundRefusalKind: refundRefusedByProvider ? \"refused_send\" : refundManualReason === \"provider-unreadable-permanent\" ? \"refused_check\" : null, // Priced by this route from the row, not chosen by a person - and absent wherever the // figure is absent, so a row with no cap never claims a source for one. A spread rather // than a conditional value, so the source lands with the figure and a scan reading the // text sees a literal rather than an expression. refundOwedMinor: refundOutcome === \"refunded\" ? null : Math.max(0, totalMinorForRecord - refundedMinor), ...(refundOutcome === \"refunded\" ? {} : { refundOwedSource: \"cap\" }), // Written with the cap and cleared with it: a base that outlives its cap // prices the next cap against a figure from an older obligation (row 1300). // Written with the cap and cleared with it, from the same row the cap came // from, re-read at the write: a base read separately is a second instant // (row 1300), and the provider's webhook settles money on this row while // the refund call is in flight (row 1597). refundSettledBaseMinor: refundOutcome === \"refunded\" ? null : refundSettledMinor, }), client, // The movement this door makes, in the order's log. // // Row todo-01MB13CKYZ2D11DF194WNDACCY: this write raised `refundedMinor` and appended // only `dispute_resolved`, so the column carried money the log had never heard of. The // fold's `committedMinor` is what every screen reads beside the column and what a later // decision caps against, and on a resolved dispute it stayed behind the column by the // whole refund - the same shape the cancel route closed by handing its record write a // builder (`cancelOrder`'s `committedEvent`). // // The amount is the room this door is filling, not the order's total: the columns are // written from a re-read inside the writer, and `refundedMinor` may already carry money // a case committed. So the movement is `total - what the row already holds`, which is 0 // on a row already at or above its total - and 0 appends nothing, because a write that // moved no money has no movement to record. // // The movement, and only on the arm that has no raise: `refunded` is money that went // back, and that money is appended by `raiseRefundedMinorToTotal` in the same // transaction as the column and the marker. Appending it here as well would count the // same money twice - the first version of this cut did exactly that, and the replay // compared a log that named a settlement against a marker that named none, then found // the same money again when the provider's own webhook raised the marker. // // `manual` is money a person still owes, so it is `refund_committed` in the `manual` // window and the builder is the right place for it: this write is the whole statement // there, and there is no marker to raise because nothing has moved. ({ refundedMinor }: { refundedMinor: number }) => { if (refundOutcome === \"refunded\") return undefined; const movedMinor = Math.max(0, totalMinorForRecord - refundedMinor); if (movedMinor === 0) return undefined; return { orderId, kind: \"refund_committed\", actorType: \"admin\", actorId: req.user?.id ?? null, // The resolution, and the row's own position through `position: \"rowVersion\"`: a // second dispute on this order resolved later is a second movement, and a key built // from the resolution alone would make it read as a retry of the first. discriminator: `dispute:${resolution}`, position: \"rowVersion\", data: { amountMinor: movedMinor, window: \"manual\" }, }; }, saw, );",
    reason:
      "The descriptor the delivery-dispute door hands to `recordRefundOnOrder` (`resolveDeliveryDispute`'s `write`): it writes the order's total, priced from the row the writer re-reads, and on a row already committed past its total it writes no figure at all - the omission is why it is not routed, since the writer takes a value and this shape is \"write the total, or write nothing and still land the status, the cap and the base\". Re-read on 2026-12-30, when this door began appending the movement it makes: the same statement now passes a second argument, the event builder, so the descriptor's text changed and this entry follows it rather than quoting a call shape. The claim it states is the one the write has always had - the figure is the order's total or nothing, never a smaller figure than the row already holds - and what is new is that the movement is also named in the order's log, `refund_settled` for a provider refund and `refund_committed` in the `manual` window for a hand refund, with a movement of zero appending nothing. One entry, not two: the census keys on file, function and the whole statement, and this is the only statement in `write` that writes the column.",
  },
  {
    file: "apps/order-service/src/controllers/order/orders.ts",
    fn: "settleManualOrderRefund",
    // It fills a figure that was absent and appends the movement through `recordRefundMovementIn`.
    // The kind is the helper's to write, so the claim is that this site appends, not which kind.
    appends: true,
    stmt: "const filled = await tx.orders.updateMany({ where: { id: orderId, OR: [{ refundedMinor: null }, { refundedMinor: { isSet: false } }], }, data: { refundedMinor: goneBackMinor }, });",
    reason:
      "Excluded by name rather than by shape, and the one site in the census that silently does nothing and returns success: its where is `OR: [{ refundedMinor: null }, { refundedMinor: { isSet: false } }]`, a fill from nothing, and a miss only skips the log entry below it. Its where is the whole of its safety, so it cannot be routed until its caller can tell a miss from a refusal.",
  },
  {
    file: "apps/order-service/src/controllers/order/orders.ts",
    fn: "refundRecord",
    // The cancel route's patch: it returns the record and `cancelOrder` performs the write, so the
    // append is the caller's - and `cancelOrder` appends `refund_committed` for the cancel it makes.
    callers: ["apps/order-service/src/controllers/order/orders.ts:cancelOrder"],
    appendsAt: ["apps/order-service/src/controllers/order/orders.ts:cancelOrder"],
    stmt: "return { refundStatus, refundProviderRefusedAt: refusedAt, refundRefusalKind: refusalKind, refundProviderState: providerReading, refundProviderReadAt: providerReading !== null ? new Date() : null, // Not the settled arm. That arm's figure is raised by `raiseRefundedMinorToTotal` after // this write, and an absolute figure here is the write that lowers a row a case decision // has already refunded past its total: a case records what the provider actually paid, so // `refundedMinor` can sit above the order's total, and the buyer cancelling afterwards used // to cut it down to the total - the seller's net revenue then read higher than the money // that went back. // // So the arm that can see such a row writes no figure at all rather than a smaller one. // Above the total the column already holds the money that went back and there is nothing // left to commit, while the rest of this record - the status, the cap of zero, the base the // cap is measured from - still lands, so the row is still listed in the refund queue and // still a person's to read. It is the omission the obligation writer already makes, though // not on the same condition: `recordRefundObligation` (order-refund-record.ts:497-509) // withholds the figures whenever any refund figure on the row is above zero and writes only // `refundStatus: \"pending\"`, because that write is closing a window and pricing nothing; // this write withholds only when `refundedMinor` is above the total, because below the // total the cancel is the writer that commits the rest, which the control case pins. The // reason is shared and the rule is not. A figure restated from the total writes a complete // refund over a partial one. A refusal here would stop the buyer's cancellation to protect // a column that does not need to move, which is the wrong trade on a buyer's own action. ...(refundStatus === \"refunded\" || refundedMinor > totalMinor ? {} : { refundedMinor: totalMinor }), ...(isCashOnDelivery ? { refundNote: \"The buyer paid in cash, so a person has to hand the cash back and record it.\" } : {}), // What a person still has to send, written with the status. This // is the path that puts a card refund in the queue every day, and // without it every new row lands with no amount recorded. A pending // refund carries it too: a pending refund that stops retrying is // listed by the queue, and the money is not back either. // Priced by this route from the row, not chosen by a person; absent wherever the figure is, // so a row with no cap never claims a source for one. refundOwedMinor: refundStatus === \"manual\" || refundStatus === \"pending\" ? Math.max(0, totalMinor - refundedMinor) : null, ...(refundStatus === \"manual\" || refundStatus === \"pending\" ? { refundOwedSource: \"cap\" } : {}), // Written with the cap and cleared with it, from the same row the cap came // from: a base read separately is a second instant (row 1300). refundSettledBaseMinor: refundStatus === \"manual\" || refundStatus === \"pending\" ? refundSettledMinor : null, // A settled refund clears the sentence the cancellation claim wrote // about a refund that was still waiting. Left on the row it outlives // the refund and reads as current on every surface that shows it. ...(refundStatus === \"refunded\" ? { refundNote: null } : {}), };",
    reason:
      "The data builder this route hands to `recordRefundOnOrder` at :10759, and the one site in the census that withholds a figure rather than writing a smaller one: it writes the order's total, priced from the row re-read inside that call, and on a row already committed past its total it writes no figure at all. That omission is why it is not routed: the writer takes a value, and the shape here is \"write the total, or write nothing and still land the status, the cap and the base\" - a choice one value cannot express. Routing the writing arm would also refuse on the row that omits, which is a buyer's cancellation stopped to protect a column that does not need to move. Re-read on 2026-12-29, when this callback began carrying the provider's last reading: the `refundStateAtProvider` answer the case door already took, or the send's own `refunded` / `pending` result, written as `refundProviderState` and `refundProviderReadAt` beside the status. The figures, the stamp and the kind are unchanged; the reading is added, and it is absent wherever the door holds a reason rather than a state.",
  },
  {
    file: "apps/order-service/src/controllers/order/reconciliation.ts",
    fn: "closeLostChargeback",
    // The close ends the committed figure at the marker, which is a movement in the other
    // direction; it appends it through `recordRefundMovementIn`, and the helper names the kind.
    appends: true,
    stmt: "const closed = await tx.orders.updateMany({ where: closeWhere, data: { needsReconciliationAt: null, reconciliationClearedAt: now, reconciliationClearedBy: req.user.id, reconciliationClearedReason: reason.slice(0, 500), // The loss is named, not written as a bare figure (row 2054). The columns are the roll-up of // the disputes the order names, and this close can land on a row that already carries an // earlier loss on the same payment: writing the figure here would replace that loss with // this one. The id is named with this write and the figure recomputed from the ledger below, // which is the same derivation every other arm uses. // // A row whose dispute id cannot be read keeps the old write, because a figure with no // identity cannot be recomputed and dropping it would report the seller's revenue as whole. ...(lossIdsToName.length > 0 ? { chargebackLossIds: { push: lossIdsToName } } // The bank's figure, written BEFORE the sync on purpose, because the ledger writer // prices this order's debit FROM this column: `chargebackEntryFor` caps the debit at // what the shop earned and at this figure, so a row that reaches the sync with no // figure recorded is debited the whole earning - a bank that took 100.00 taking 306.00 // out of the wallet. It is overwritten below with the debit the sync actually wrote, so // what the order keeps is the wallet's figure and the request is only the cap's input. : { chargebackLostMinor: amountMinor, chargebackLostAt: now }), // The queued refund ends here. Nothing is sent and nothing is owed: the // provider holds no refund on this payment, and the buyer's money came back // through the bank. Left behind, the status would keep the row in the refund // queue asking a person to pay money the bank already returned. ...(abandonedRefund ? { // The row's own figure decides the status (row 4,439): the committed figure below // is what the marker says moved, and when it is real the close keeps the refund // priced instead of erasing it, with the marker saying the provider reported none. ...(abandonedClose.keepsStatus ? { refundStatus: \"refunded\", refundSettledMinor: abandonedClose.settledMinor, ...(abandonedClose.saidNoneAt ? { refundProviderSaidNoneAt: abandonedClose.saidNoneAt } : {}), } : { refundStatus: null }), refundOwedMinor: null, refundSettledBaseMinor: null, // The committed figure ends at what the marker says actually moved - the // invariant this file states above the reservation arm: after a release, // refundedMinor equals refundSettledMinor, and only money that really went // back stays recorded as refunded. Assigning the marker is that invariant by // construction, where subtracting a reservation would not be: there is no base // to price from here, because this same write nulls the base the reservation // arm prices its release from. An absent marker means no refunded money is on // record and the figure goes with it; a marker at zero says the same thing // written down; a marker above zero is the money that moved, and it stays. refundedMinor: settledToRecord, refundNote: `The refund queued on this order was not sent: the bank took the payment back through a chargeback and the payment provider shows no refund on it. Abandoned by the reconciliation close: ${reason}`.slice( 0, 500, ), } : {}), // The reservation arm ends the same way and for the same reason. A hand refund // the chargeback cancelled is not a refund anybody will send: the bank already // returned the buyer's money. Left on the row, manual_pending keeps // reservedRefundHoldMinorForShop reading a live reservation, so the seller's // available figure stays reduced for a payout that will never happen. // // The refund queue will not pay this row: it excludes a row carrying a loss, through // `chargebackLossAbsentWhere` (packages/utils/reconciliation-chargeback.ts) - the rule, // named rather than a line, because the line this cited had drifted off the arithmetic it // claimed to be. The case's own close releases a reservation on // the case path instead (case-decision.ts:579), so this close is not the only // writer that releases one. // // The note is the one order-cancel's loss branch writes, so every loss path says // the same sentence about the same event. ...(reservationRefund ? { // Same rule, same guard (row 4,439): a row whose own figure records money that // went back keeps it priced when the reservation comes off. ...(reservationClose.keepsStatus ? { refundStatus: \"refunded\", refundSettledMinor: reservationClose.settledMinor, ...(reservationClose.saidNoneAt ? { refundProviderSaidNoneAt: reservationClose.saidNoneAt } : {}), } : { refundStatus: null }), refundOwedMinor: null, refundSettledBaseMinor: null, refundNote: CHARGEBACK_LOSS_NO_REFUND_NOTE, } : {}), }, });",
    reason:
      "The close's own where - `closeWhere` - is built from the row read outside the transaction, so the claim it writes under was read before this write's transaction opened. The figure it writes is the marker's own value, so its claim on the figure is the marker pin it already carries; routing it is a later cut with its own argument. Re-keyed on 2026-12-31 for row 3449: the reservation arm's comment inside this statement cited settle-pending-refund.ts:243 for an exclusion that is not in that file and now names `chargebackLossAbsentWhere`. The comment moved, the write did not - same two arms, same values, same closeWhere. This is the second instrument pinning the same text; the first is check-refund-status-one-writer, and both moved in the same commit.",
  },
  {
    file: "apps/order-service/src/utils/case-decision.ts",
    fn: "settleManualRefund",
    // The release arm: the reservation comes off the column and `recordRefundMovementIn` appends the
    // release in the same transaction.
    appends: ["refund_settled"],
    stmt: "const released = await tx.orders.updateMany({ where: { id: orderCase.orderId, refundedMinor: reserved, ...sameNumberAsRead(\"refundSettledMinor\", fresh?.refundSettledMinor), refundStatus: reservationHoldingStatusClause(fresh?.refundStatus), }, // The status moves with the figures, so the order stops carrying a stale // `manual_pending` token. It is not a queue leak: the order-side queue arm excludes // a recorded loss (`chargebackLossAbsentWhere`, orders.ts:5898-5912), and the case // arm drops the row the moment this transaction writes the case `manual_settled`. // What the stale token does is misdescribe the order to every other reader of the // column, and it leaves the row in a state the settle and reopen routes both refuse. // On a loss recognised by amount alone, the seller's card reads the held row with no // cap as unpriced and says a person is needed, on a case that is now settled; a row // carrying `chargebackLostAt` takes the card's lost-chargeback arm before it reaches // that, so the narrower shape is the one this names. // // Null is the state the sibling lost-chargeback close leaves, and the honest one // here: nothing is owed to the buyer and nothing was paid by us. It is not // \"refunded\", which would claim a refund we made and would be priced from // `refundedMinor` by readers using netRevenueOf. // // The notice stamp goes in the same write. It is per entry into \"manual_pending\", // and this transaction is the end of that entry: left set, the next entry into // \"manual_pending\" would not notify anyone, because the claim at :2345-2353 only // matches an unset stamp. The hand-payout settle clears it in its own compare-and-set // ahead of its status write (:1001-1016) because that write changes the value the // clear matches on; here the guarded write below is the one that changes it, so one // write covers both. data: { refundedMinor: committedAfterRelease, // The refund status through the shared close write, so a figure that really moved keeps // the status that makes it priced: nulling `refundStatus` on a row whose `refundedMinor` // is above zero is what credited the seller for money that went back to the buyer (row // 4,439). No provider marker here - this close recorded the refund itself, so no provider // was asked and none disagreed. The status is spelled here rather than spread from the // helper for the reason that file states: a spread status is a write neither refund // census can see. ...(refundClose.keepsStatus ? { refundStatus: \"refunded\", refundSettledMinor: refundClose.settledMinor } : { refundStatus: null }), // The obligations this release ends, as this arm has always ended them: the cap, the base // the cap was priced from, and the sentence. Only the status and the settled figure are // the helper's to decide. refundOwedMinor: null, refundSettledBaseMinor: null, refundNote: null, refundNotifiedAt: null, }, });",
    reason:
      "The release that also writes `refundStatus`, and the refund-status census reads the `data` of orders writes: a status written through this writer is a statement that census cannot see, so this write cannot route until that census can.",
  },
  {
    file: "apps/order-service/src/utils/case-decision.ts",
    fn: "settleManualRefund",
    // The settle arm: the payout is money that moved, and the `refund_settled` entry above this
    // write is what says so.
    appends: ["refund_settled"],
    stmt: "const cleared = await tx.orders.updateMany({ where: { id: orderCase.orderId, refundStatus: \"manual_pending\", // The figures this subtraction was computed from, so two settles cannot race one // correction: a row whose committed figure or marker moved since the read is not the row // this priced. ...sameNumberAsRead(\"refundedMinor\", fresh?.refundedMinor), ...sameNumberAsRead(\"refundSettledMinor\", fresh?.refundSettledMinor), }, data: { refundStatus: \"refunded\", // The payout the ledger row above records is money that moved, and // `refundSettledMinor` is the only column that says so: the settle used to leave // it at zero and leave `refundSettledAt` empty, so an order the platform had paid // cash out on claimed nothing had come back and carried no stamp of when it did // (row 1287). Nothing read it wrongly today - every money reader asks the status // first, and a refunded row answers from `refundedMinor` - but four writers price // a base from this marker (case-decision.ts:1715, order-cancel.ts:142, // settle-pending-refund.ts:367, orders.ts:1872) and are safe only because each of // them refuses a refunded order first. This is a record gap the revenue rule masks, // not a live revenue error, and it is closed here rather than left to the order of // two checks in somebody else's code. // // The marker is raised by what moved, never assigned to the decision's figure: a // provider refund that paid part of this decision already raised it, and the // payout here is the remainder. Same write, same transaction, and the one helper // that writes these two columns (order-refund-record.ts:64). ...settledMarkerFor({ currentMarker: fresh?.refundSettledMinor, statusBefore: \"manual_pending\", amountMovedMinor: payoutMinor, committedTotalAfterMinor: reserved, now, }).data, // The reservation less the part the provider already settled, floored at the marker this // write leaves. See the block above the update for why the floor and why the subtraction // cannot exceed what the reservation added. refundedMinor: committedAfterMinor, refundOwedMinor: null, refundSettledBaseMinor: null, refundNote: null, // Which rail moved this money, and nothing about the figure. A person paid it out, so no // provider was asked to return the platform's commission; the commission is given back on // a refund either way, and the money readers price it from the kept share without reading // this stamp. What it buys is the sentence: a commission that came back on a refunded // order otherwise cannot be told apart from one nobody recorded. platformFeeKeptAt: now, }, });",
    reason:
      "The settle that writes the settled marker through `data` (`settledMarkerFor(...).data`), which the writer refuses by name: the marker moves by an amount of its own while the figure is set to another, and one statement through this writer cannot state both.",
  },
  {
    file: "apps/order-service/src/utils/order-refund-record.ts",
    fn: "recordRefundedMinor",
    // The increment primitive: it writes the column and nothing else, and every caller appends the
    // movement it decided on. The three call sites are read below, so a fourth is a finding.
    callers: ["apps/order-service/src/utils/case-decision.ts:decideCase", "apps/order-service/src/utils/order-refund-record.ts:withRefundedMinor"],
    // `withRefundedMinor` performs the write and does not append in its own body: the movement is
    // logged by the two functions that call it, one arm each, so the append sites are named where
    // they are rather than where the write is. That is the gap this field exists for, and it is
    // written down here rather than papered over with a caller that appends nothing.
    appendsAt: [
      "apps/order-service/src/utils/case-decision.ts:decideCase",
      "apps/order-service/src/utils/case-refund-reinstated.ts:repriceForClearedLoss",
      "apps/order-service/src/controllers/order/cases.ts:clearUnattributedRefund",
    ],
    // Which way each append site's write went, and the kind it logs for it. This is the pairing the
    // census did not have: an append proves the log heard about the write, and this proves it heard
    // the right thing. `decideCase` answers from the status, so it carries both kinds - the settled
    // arm logs `refund_settled` and the not-sent arm `refund_committed`, and a site that stopped
    // carrying one of them is a finding. The two reservation sites log `refund_committed`, because
    // `moneyMoved` is absent on their call and `recordRefundedMinor` takes the reservation arm: no
    // money moved, so a `refund_settled` there would tell the fold money came back that did not.
    // Keyed on the call site, not the function. `decideCase` calls the primitive twice and passes a
    // different `moneyMoved` each time - the status at one call, the literal `true` at the other -
    // so a function key could not express the difference and a per-arm comparison could not be built
    // on it. The key is the call's own ORDINAL among this function's calls to the primitive, resolved
    // to its line at scan time: a line moves whenever anything above it grows, and a key that moves
    // has to be re-pointed by hand - tonight one was re-pointed at the wrong call.
    money: [
      {
        at: "apps/order-service/src/utils/case-decision.ts:decideCase#1",
        moves: "status",
        kinds: ["refund_committed", "refund_settled"],
      },
      {
        at: "apps/order-service/src/utils/case-decision.ts:decideCase#2",
        moves: true,
        kinds: ["refund_settled"],
      },
      {
        // A passthrough: the call passes `input.moneyMoved`, so the decision is at this function's
        // own callers and the kinds are the ones their append sites write.
        at: "apps/order-service/src/utils/order-refund-record.ts:withRefundedMinor#1",
        moves: "caller",
        kinds: ["refund_committed"],
      },
    ],
    stmt: "const written = await input.tx.orders.updateMany({ where: { id: input.orderId, ...(unset ? { OR: [{ refundedMinor: null }, { refundedMinor: { isSet: false } }] } : { refundedMinor: alreadyRefunded }), // The marker, pinned to the figure this transaction read, on EVERY path that reaches this // write. It is not conditional on this write carrying the marker, and an earlier version of // this comment said it was: every path here prices its committed figure from // `fresh?.refundSettledMinor` - `committedRefundDelta`'s `settledBeforeMinor` on the // moneyMoved arm, `reservationDelta`'s `movedMinor` on the other - so a marker that rose in // the window makes both figures stale, whether or not the marker itself is written. Measured // on the pending-decision shape (`moneyMoved: true, moneySettled: false`) with the marker // raised 0 to 20000 inside the window: unpinned, the call answers ok and 5000 of committed // money is never counted. // // A top-level AND beside the OR above, not inside it: `sameNumberAsRead` answers an absent // marker with its own `{ OR: [...] }`, and a second top-level OR key would replace the first // rather than merge with it - the committed-figure arm would disappear on exactly the rows // whose marker is null, which are the ones this pin exists for. That composition is carried // by the \"keeps the committed-figure arm\" case, not by this paragraph. AND: [sameNumberAsRead(\"refundSettledMinor\", fresh?.refundSettledMinor)], // No id clause: the claim is decided above, from the row this transaction read. }, data: { // An increment, never an assignment: it can only add to what the order has // already refunded, whoever else is writing. refundedMinor: unset ? committedMinor : { increment: committedMinor }, // The settled marker rides this same guarded write, under this same condition: a // refund that moved and a refund that was only committed differ by this field and // by nothing else, so writing them apart is how they drift. ...((input.moneySettled ?? input.moneyMoved) ? settledMarkerFor({ currentMarker: fresh?.refundSettledMinor ?? null, statusBefore: fresh?.refundStatus ?? null, amountMovedMinor: input.amountMinor, committedTotalAfterMinor: alreadyRefunded + committedMinor, now: new Date(), refundIds: input.refundId ? [input.refundId] : undefined, }).data : {}), updatedAt: new Date(), }, });",
    reason:
      "An increment, never an assignment: `{ increment: committedMinor }` can only add to what the order has already refunded, whoever else is writing. This writer takes a number, so routing it would convert an add into a read and set.",
  },
  {
    file: "apps/order-service/src/utils/order-refund-record.ts",
    fn: "raiseRefundedMinorToTotal",
    // It raises the column to the total and appends the `refund_settled` entry in the same write,
    // carrying the money that moved rather than the column's shortfall.
    appends: ["refund_settled"],
    stmt: "const written = await input.tx.orders.updateMany({ where: { id: input.orderId, // The caller's guard and this field's own condition are both ANDed, never // merged as sibling keys: a guard that carries its own OR (the absent-field // arm a null status needs) would otherwise be overwritten by the amount's. AND: [ ...(input.guard ? [input.guard] : []), unset ? { OR: [{ refundedMinor: null }, { refundedMinor: { isSet: false } }] } : { refundedMinor: recorded }, // The marker as this transaction read it, because the entry this write appends names the // figure the marker stands at once it lands. Without the pin, a marker that moved in // between would leave the entry naming a figure the row has already left - a mislabelled // movement, which is the quiet kind of wrong. Pinned, that write misses and the caller // reports the conflict. sameNumberAsRead(\"refundSettledMinor\", fresh?.refundSettledMinor), // The refusal is on the ids, never on the figure: a raise that refused because the // marker looked wrong would block a legitimate refund, while one that refuses // because this refund was already counted or already reported failed is the only // refusal that means anything. // No id clause in this where, on purpose. Prisma leaves an omitted String[] ABSENT // in the document and materialises [] only when the row is read back, and its // generated filter for \"this list does not contain X\" ANDs the $in with a // `$ne $$REMOVE` guard that excludes an absent field - so a where-side refusal // rejects most real rows. The refusal is decided in code below, from the row this // transaction just read, and the write stays a compare-and-set on values every // document has. ], }, data: { // An increment, never an assignment, except on a row that has no amount at // all - where there is nothing to lower. refundedMinor: unset ? input.totalMinor : { increment: differenceMinor }, // The settled marker rises by the money that moved, never by the column's shortfall. // // The two are different figures and the difference is a reservation: `recordRefundedMinor` // raises `refundedMinor` without touching the marker when nothing has moved yet, so a case // decision that reserved 300 of a 1,000 order leaves the column at 300 and the marker at 0. // A provider refund of the whole charge then moves 1,000, and the column's shortfall is 700 - // writing 700 to the marker would record 700 of the 1,000 that went back, word the buyer's // page \"partly refunded\" over a fully refunded order, and price a later hand payout from a // marker that undercounts the money. So the marker rises to the total, by what the marker has // not yet counted: `totalMinor - markerBefore`, which is the money this refund moved and the // record had not. // // It still never assigns the total: a part refund already settled 150 of a 300 order leaves // the marker at 150, and the write that settles the rest adds the other 150. Assigning the // total here would read 450 settled on a 300 order, which is the arithmetic that goes wrong // in a part-then-full sequence. ...marker.data, // The movement rides the same write as the figure it describes, so the account and the marker // cannot drift apart. Only when the figure moved: an entry recorded for money this write did // not add is the account and the marker stating different things. ...(marker.moved ? { refundSettledMovements: { push: [movement] } } : {}), ...(marker.moved && wantedIds.length > 0 ? { refundSettledIds: { push: wantedIds } } : {}), updatedAt: new Date(), }, });",
    reason:
      "An increment, and the same reason as the statement above: the difference is added to whatever the column holds, which is the property that makes two refunds land as one total.",
  },
  {
    file: "apps/order-service/src/utils/reconciliation-refund-write.ts",
    fn: "providerRefundWrite",
    // A descriptor, not a write: the two doors that consume it perform the write and append the
    // movement - `clearReconciliation` through `appendRefundSettledIn`, and the expiry decision
    // through `decideInTransaction`'s `appendRefundSettledForLanding`.
    callers: ["apps/order-service/src/controllers/order/reconciliation.ts:clearReconciliation", "apps/order-service/src/utils/order-expiry-decision.ts:orderWriteFor"],
    appendsAt: ["apps/order-service/src/controllers/order/reconciliation.ts:clearReconciliation", "apps/order-service/src/utils/order-expiry-decision.ts:decideInTransaction"],
    stmt: "return { recordsMoney: true, where: recorded === 0 ? { OR: [...unset(\"refundedMinor\").OR, { refundedMinor: 0 }] } : { refundedMinor: recorded }, data: { refundStatus: REFUND_STATUS_REFUNDED, // Same reason as the arm above: the money is back, so nothing is owed. refundOwedMinor: null, refundSettledBaseMinor: null, refundedMinor: refunded, ...settled, }, };",
    reason:
      "A returned write descriptor whose where is built from the figure the caller read before this write's transaction: the claim is the stale read's, and the writer's own pin is a later instant.",
  },
  {
    file: "apps/order-service/src/utils/refunded-minor-write.ts",
    fn: "writeRefundedMinor",
    // The writer every routed site goes through: it sets the figure its caller asked for, and the
    // append is the caller's, because only the caller knows what the write meant.
    callers: ["apps/order-service/src/utils/case-decision.ts:decideCase", "apps/order-service/src/utils/order-refund-record.ts:releaseRefundedMinor"],
    appendsAt: ["apps/order-service/src/utils/case-decision.ts:decideCase", "apps/order-service/src/utils/order-refund-record.ts:releaseRefundedMinor"],
    stmt: "const written = await input.tx.orders.updateMany({ where: { id: input.orderId, AND: claim }, data: { ...(input.data ?? {}), refundedMinor: requestedMinor, }, });",
    reason:
      "The one writer itself. Every routed site reaches the column through this statement, and its claim is built from its own read inside the caller's transaction plus the caller's `expectMinor`.",
  },
  {
    file: "apps/order-service/src/utils/settle-pending-refund.ts",
    fn: "settlePendingRefund",
    // The hand-off arm writes the figure the provider moved and appends `refund_committed`, or
    // `refund_unverified` when the provider could not be read.
    appends: ["refund_committed", "refund_unverified"],
    stmt: "const written = await tx.orders.updateMany({ // The figure the movement is measured from is pinned to what this pass read. Without it a // writer that raises `refundedMinor` between the read above and this write has its figure // replaced by the absolute total, while the event appended below claims `total - the stale // read` - an overstatement, and nothing would red. The same guard the reconciliation clear // and the cancel route state with `sameNumberAsRead`. where: { id: order.id, AND: [{ refundStatus: 'pending' }, sameNumberAsRead('refundedMinor', order.refundedMinor)], }, // A person owes this money, so the order records the amount committed: a // case must not decide the same total again on top of it. data: { refundStatus: 'manual', // The hand-off writes a manual obligation of its own, and no provider refused it, so a stamp it // is not writing goes with the state it described rather than pairing with this one. What it // must not do is clear a stamp the row arrived with: that stamp is a provider's refusal, and // deleting it leaves the row reading as a plain hand-over whose reason was never recorded - the // defect this row is about, one door over. refundProviderRefusedAt: refusalStamp, // A CARRY, NOT A DECISION. This arm refused nothing, so it must not decide what the row's // refusal was - it carries the kind the row arrived with. Gating it on the stamp was a claim // this arm never read: a refused CHECK writes the kind and no stamp by design, so the gate // dropped exactly the rows whose kind was the only record of the refusal. refundRefusalKind: (order as any).refundRefusalKind ?? null, // The provider's last words, typed, and the age of them - the one fact this arm used to // leave behind in `refundNote`, which the next failed attempt overwrites. Both keys are // written on every hand-over: null is a reading too, and it says nobody asked, which is // what a row written before the columns existed says. refundProviderState: providerState, refundProviderReadAt: providerState !== null ? new Date(now) : null, // Only when the total prices a refund, which is not the same question as whether it is a // finite number: a stored negative is finite, so this arm wrote it into refundedMinor as a // negative reservation - money that went back, recorded as minus 250.00 - and a stored zero // wrote a reservation of nothing. The door asks this question with the same predicate, so the // two cannot drift apart. // An unpriced row must not acquire a commitment from the order total on hand-off. ...(committedFigureMinor !== null ? { refundedMinor: committedFigureMinor } : {}), // Why the queue row exists, written with the status that puts it there - or no cap at all, // with the base cleared beside it, when there is no figure to write. // The sweep priced this cap from the row; a row with no figure records no source either. refundOwedMinor: capRecorded ? owedMinor : null, ...(capRecorded ? { refundOwedSource: \"cap\" } : {}), // The marker this cap is measured from, written with it. refundSettledBaseMinor: capRecorded ? Math.max(0, Math.round(Number(order.refundSettledMinor ?? 0))) : null, // The provider's own last words when there are any: a queue row with a // blank reason is worse than no queue. refundNote: !capRecorded ? 'The refund could not be confirmed for more than a day, and this order has no figure that can be priced from its total, so the amount has to be priced from the payment record before it is settled.' : cash ? 'The cash refund was not handed over within a day, so a person has to hand it back and record it.' : refusalStamp ? // The row arrived carrying a refusal, so the sentence that says why it is here is that // refusal's own note. \"Nobody could confirm it for more than a day\" is false here: the // provider answered, plainly, and nothing was going to ask again. (order.refundNote ?? PROVIDER_REFUSED_REFUND_NOTE) : order.refundNote ? `The refund could not be confirmed for more than a day. ${order.refundNote}` : 'The refund could not be confirmed with the payment provider for more than a day, so a person has to settle it.', }, });",
    reason:
      "The hand-off arm: its where pins `sameNumberAsRead('refundedMinor', order.refundedMinor)`, the figure this pass read before the transaction, and the writer's pin is a later instant - so routing it would trade a claim about the read for a claim about the write. Re-read on 2026-12-29, when the hand-over began recording the provider's last reading beside the status it writes: `refundProviderState` and `refundProviderReadAt`, from the same pass's `refundStateAtProvider` answer that used to reach this row only inside `refundNote`. The status, its guard and the figures are unchanged - the two keys land beside them, written only when a provider was actually asked, and the row's own comment says why a reading is not a state.",
  },
  {
    file: "apps/order-service/src/utils/settle-pending-refund.ts",
    fn: "settlePendingRefund",
    // The cash arm, the same two kinds as the hand-off above: committed money, or an unreadable
    // provider recorded as unverified.
    appends: ["refund_committed", "refund_unverified"],
    stmt: "const written = await tx.orders.updateMany({ // Pinned for the same reason as the day-old arm: the movement is measured from this read, // so the write must refuse if the column moved since. where: { id: order.id, AND: [refundableFrom('pending', 'unverified'), sameNumberAsRead('refundedMinor', order.refundedMinor)], }, data: { refundStatus: 'manual', // The stamp the row arrived with, carried rather than cleared: a cash hand-back or a // nothing-to-refund answer is not a refusal this arm made, and nulling the column was a // claim about the row's history the pass never read. With `manual` beside it, the stamp is // what the buyer's refusal sentence is derived from. refundProviderRefusedAt: refusalStamp, // A CARRY, NOT A DECISION. This arm refused nothing, so it must not decide what the row's // refusal was - it carries the kind the row arrived with. Gating it on the stamp was a claim // this arm never read: a refused CHECK writes the kind and no stamp by design, so the gate // dropped exactly the rows whose kind was the only record of the refusal. refundRefusalKind: (order as any).refundRefusalKind ?? null, // The figure, when the total prices one. A commitment already on the row is NOT preserved // here, and that is the code's intent rather than an oversight: a cash order with nothing // to refund at the provider owes the whole total at the door, so a smaller commitment is // raised to it. What is withheld is only the figure on a row whose total cannot price one - // an unpriceable total would store NaN in the column a later decision reads as money. The // status and the note below still land, so the row moves and a person is told to hand the // cash back; what is withheld is the cap, not the decision. ...(manualFigureMinor !== null ? { refundedMinor: manualFigureMinor } : {}), ...(cash ? { // Priced by this sweep from the row, not chosen by a person. refundOwedMinor: owedMinor, refundOwedSource: \"cap\", refundSettledBaseMinor: Math.max(0, Math.round(Number(order.refundSettledMinor ?? 0))), } : {}), refundNote: refusalHere ? PROVIDER_REFUSED_REFUND_NOTE : manualNothingToRefundNote, }, });",
    reason:
      "The cash arm, pinned the same way and for the same reason as the hand-off above: the movement is measured from the figure this pass read, so the write must refuse if the column moved since.",
  },
  {
    file: "scripts/repair-refunded-minor.js",
    fn: "main",
    // A correction, and the one site in this list that must not append: it puts a drifted column
    // back to what the ledger says. No money moves, so an event here would tell the fold a movement
    // happened that did not - and the fold would then disagree with the column in the other
    // direction, which is the state the repair exists to remove.
    correction:
      "A hand-run repair of a drifted column, not a movement: the figure it writes is the ledger's, already recorded by the writes that moved the money, so the log is right and only the column is wrong.",
    stmt: "const result = await prisma.orders.updateMany({ where: writeWhere(order), data: { refundedMinor: plan.refundedMinor }, });",
    reason:
      "A hand-run repair tool rather than a request path: it recomputes the column from the ledger for the rows a person names, writes the figure its own `writeWhere(order)` guards on the row it read, and exits non-zero when a row moved. It is the site the writer's own header did not name until this census found it, and the header names it now; it cannot route without a transaction and a claim the script does not have.",
  },
];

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

const propKey = (node) =>
  ts.isIdentifier(node.name) ? node.name.text : ts.isStringLiteral(node.name) ? node.name.text : "";

const calleeName = (call) => {
  const expression = call.expression;
  if (ts.isPropertyAccessExpression(expression)) return expression.name.text;
  if (ts.isIdentifier(expression)) return expression.text;
  return "";
};

// The model a write call targets: `tx.orders.updateMany` -> "orders", `orders.update` -> "orders",
// `prisma.order_cases.update` -> "order_cases". The rule is scoped to one model, so this is what
// decides whether a write is in scope at all.
const calleeModel = (call) => {
  const expression = call.expression;
  if (!ts.isPropertyAccessExpression(expression)) return "";
  const receiver = expression.expression;
  if (ts.isPropertyAccessExpression(receiver)) return receiver.name.text;
  if (ts.isIdentifier(receiver)) return receiver.text;
  return "";
};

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

// Does this property assignment write the column where it stands?
function inlineWrite(prop) {
  let current = prop.parent;
  let viaKey = null;
  while (current) {
    if (ts.isCallExpression(current)) {
      const name = calleeName(current);
      if (!WRITE_CALLEES.has(name) || !viaKey) return null;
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

// Does a write call on the scoped model in this file carry `name` as its data, directly or spread?
// An object built first and written second is how several arms write: the decision is in the object
// literal and the write is a few lines down.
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

// Is this function's name handed to one of the patch helpers as an argument in this file? A builder
// declared above the call and passed by name - `const refundRecord = (...) => { ... return { ... } }`
// then `recordRefundOnOrder(orderId, claim, refundRecord, ...)` - is the same write as the inline
// arrow, one binding further away. Same file, so this is a name lookup rather than the cross-file
// resolver this check does not have.
function handedToPatchHelper(source, fnName) {
  if (!fnName || fnName === "<module>") return false;
  let hit = false;
  const visit = (node) => {
    if (hit) return;
    if (ts.isCallExpression(node) && PATCH_HELPERS.has(calleeName(node))) {
      for (const arg of node.arguments) {
        const value = unwrap(arg);
        if (ts.isIdentifier(value) && value.text === fnName) {
          hit = true;
          return;
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return hit;
}

// The outermost object literal the property sits in, when that literal is returned - from a
// `return` statement, or as an arrow's body, including the arrow a caller hands to a patch helper.
// A returned literal carrying the column under a `data` key is a write descriptor: the caller
// performs the write and this function decides it. A returned object that spreads a row is a view of
// that row, and a returned where clause is a query: neither writes, and a rule that flagged them
// would be a rule people learn to work around.
function returnedVerdict(prop, source) {
  let outer = null;
  let node = prop.parent;
  while (node && !ts.isStatement(node) && !ts.isCallExpression(node)) {
    if (ts.isObjectLiteralExpression(node)) outer = node;
    node = node.parent;
  }
  if (!outer) return null;
  let parent = outer.parent;
  while (
    parent &&
    (ts.isParenthesizedExpression(parent) ||
      ts.isAsExpression(parent) ||
      ts.isSatisfiesExpression?.(parent) ||
      ts.isConditionalExpression(parent))
  ) {
    parent = parent.parent;
  }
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
  // The patch a callback hands to a helper that spreads it into a write on the scoped model. The
  // callback is an argument of that call, so the literal is a write descriptor even though nothing
  // in this function returns it.
  if (inArrowBody) {
    let up = parent;
    while (up && !ts.isCallExpression(up)) up = up.parent;
    if (up && PATCH_HELPERS.has(calleeName(up))) return "returned write descriptor";
  }
  // A named builder passed to the helper at a distance: the literal is returned from a function
  // whose name appears in that call's arguments.
  if (handedToPatchHelper(source, enclosingFnName(prop))) return "returned write descriptor";
  let viaKey = false;
  let current = prop.parent;
  while (current && current !== outer) {
    if (ts.isPropertyAssignment(current) && current !== prop && WRITE_KEYS.has(propKey(current))) viaKey = true;
    current = current.parent;
  }
  return viaKey ? "returned write descriptor" : "returned view or query";
}

// The claim mode a `writeRefundedMinor` call states, if any. Read from the object argument's own
// property names: a spread or a variable is not a stated claim, and a call site that hides its claim
// in one is the finding rather than a shape to resolve.
function claimMode(call) {
  for (const arg of call.arguments) {
    const value = unwrap(arg);
    if (!value || !ts.isObjectLiteralExpression(value)) continue;
    const keys = value.properties.map((prop) =>
      ts.isPropertyAssignment(prop) || ts.isShorthandPropertyAssignment(prop) ? propKey(prop) : ts.isSpreadAssignment(prop) ? "<spread>" : ""
    );
    const stated = CLAIM_KEYS.filter((key) => keys.includes(key));
    return { keys, stated, spread: keys.includes("<spread>") };
  }
  return null;
}

// The function a node sits in, as a node, so the walk can read the whole body the write belongs to -
// including a builder handed to a write helper, which is part of the same write rather than a
// separate one.
function enclosingFunctionNode(node) {
  let current = node.parent;
  while (current) {
    if (
      ts.isFunctionDeclaration(current) ||
      ts.isFunctionExpression(current) ||
      ts.isArrowFunction(current) ||
      ts.isMethodDeclaration(current)
    ) {
      return current;
    }
    current = current.parent;
  }
  return null;
}

// The name a function-like node is known by in its file, or null when it has none: an arrow bound to
// a const, a method, a declaration. It is the same name `enclosingFnName` answers for a node inside
// it, so an entry's `fn` and a shape's `fn` are the same word.
function fnNameOfNode(node) {
  if ((ts.isFunctionDeclaration(node) || ts.isMethodDeclaration(node)) && node.name && ts.isIdentifier(node.name)) {
    return node.name.text;
  }
  const parent = node.parent;
  if (parent && ts.isVariableDeclaration(parent) && ts.isIdentifier(parent.name)) return parent.name.text;
  if (parent && ts.isPropertyAssignment(parent) && ts.isIdentifier(parent.name)) return parent.name.text;
  return null;
}

// Every string literal in an expression, so a `kind` chosen by a conditional counts as both of the
// kinds it can be. Nothing here evaluates anything: it reads the literals a reader would read.
function literalStrings(node, out = []) {
  if (!node) return out;
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) out.push(node.text);
  // The block matters: `forEachChild` stops walking when the callback answers anything but
  // undefined, and this function answers the array it collected. Returning it here would stop the
  // walk at the first child and read a conditional's `kind` as no kind at all.
  ts.forEachChild(node, (child) => {
    literalStrings(child, out);
  });
  return out;
}

// What a function appends, read from two shapes: a `kind` property whose value resolves to a
// movement kind, and a call to a helper known to append. The second exists because a helper can take
// a descriptor built elsewhere (`appendRefundSettledForLanding(tx, row, plan, write.data)`), where
// the kind is not in this function to read - the call is the statement there, and a helper that
// appends nothing would be the log's own defect, not this census's to judge.
function appendShape(fnNode) {
  const kinds = new Set();
  const helpers = new Set();
  if (!fnNode) return { kinds: [], helpers: [] };
  const visit = (node) => {
    if (ts.isPropertyAssignment(node) && propKey(node) === "kind") {
      for (const text of literalStrings(node.initializer)) if (MOVEMENT_KINDS.has(text)) kinds.add(text);
    }
    if (ts.isCallExpression(node)) {
      const name = calleeName(node);
      if (APPEND_HELPERS.has(name)) {
        helpers.add(name);
        for (const argument of node.arguments) {
          for (const text of literalStrings(argument)) if (MOVEMENT_KINDS.has(text)) kinds.add(text);
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(fnNode);
  return { kinds: [...kinds].sort(), helpers: [...helpers].sort() };
}

function scanFile(file, text) {
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
  const findings = [];
  const ignored = [];
  const claims = [];
  const appends = [];
  const descriptorCalls = [];
  const visit = (node) => {
    // A shorthand counts: `{ refundedMinor }` in a data object writes the column exactly as
    // `refundedMinor: refundedMinor` does, and a rule that read only the long form would be
    // switched off by the shorter spelling.
    const namesField =
      (ts.isPropertyAssignment(node) || ts.isShorthandPropertyAssignment(node)) && propKey(node) === FIELD;
    if (namesField) {
      const value = ts.isPropertyAssignment(node) ? node.initializer : undefined;
      const isSelect = Boolean(value) && value.kind === ts.SyntaxKind.TrueKeyword;
      if (!isSelect) {
        let how = returnedVerdict(node, source);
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
          });
        }
      }
    }
    if (ts.isCallExpression(node) && DESCRIPTOR_WRITERS.has(calleeName(node))) {
      // What the call itself passes for `moneyMoved`, read from the argument rather than from the
      // declaration: absent is a reservation, the literal `true` is money that moved, and anything
      // else is the caller deciding from the status. This is what makes a per-call key meaningful -
      // two calls to one function can pass different things, and the declaration has to match the
      // call it names rather than the function it sits in.
      const callData = node.arguments.find((argument) => ts.isObjectLiteralExpression(argument));
      const movesProperty =
        callData && ts.isObjectLiteralExpression(callData)
          ? callData.properties.find((property) => ts.isPropertyAssignment(property) && propKey(property) === "moneyMoved")
          : undefined;
      const movesArg = !movesProperty
        ? false
        : ts.isPropertyAssignment(movesProperty) && movesProperty.initializer.kind === ts.SyntaxKind.TrueKeyword
          ? true
          : "status";
      descriptorCalls.push({
        rule: DECLARATION_RULE,
        callee: calleeName(node),
        file,
        fn: enclosingFnName(node),
        line: source.getLineAndCharacterOfPosition(node.getStart()).line + 1,
        movesArg,
      });
    }
    if (ts.isCallExpression(node) && calleeName(node) === WRITER) {
      const mode = claimMode(node);
      claims.push({
        rule: CLAIM_RULE,
        file,
        fn: enclosingFnName(node),
        line: source.getLineAndCharacterOfPosition(node.getStart()).line + 1,
        stmt: normalise(enclosingStatement(node)?.getText(source) ?? node.getText(source)),
        mode,
      });
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  // A second pass, because a shape belongs to the function and not to the property that made it a
  // finding: the entry names a function, and what that function appends is the thing RM3 checks.
  const shapes = (node) => {
    if (
      ts.isFunctionDeclaration(node) ||
      ts.isFunctionExpression(node) ||
      ts.isArrowFunction(node) ||
      ts.isMethodDeclaration(node)
    ) {
      const fn = fnNameOfNode(node);
      if (fn) {
        const shape = appendShape(node);
        if (shape.kinds.length || shape.helpers.length) appends.push({ rule: DECLARATION_RULE, file, fn, ...shape });
      }
    }
    ts.forEachChild(node, shapes);
  };
  shapes(source);
  return { findings, ignored, claims, appends, descriptorCalls };
}

// `realTree` is the caller's statement that this scan is the repository itself, not a fixture: the
// positive control below is a statement about the real tree, so a scan of a fixture reports its own
// count without being held to it.
function scan({ rootDir = ".", roots = DEFAULT_ROOTS, allow = ALLOW, realTree = false } = {}) {
  const files = [];
  for (const root of roots) {
    const full = path.join(rootDir, root);
    if (fs.existsSync(full)) walkFiles(full, files);
  }
  const findings = [];
  const ignored = [];
  const claims = [];
  const appends = [];
  const descriptorCalls = [];
  for (const file of files.sort()) {
    const text = fs.readFileSync(file, "utf8");
    if (!text.includes(FIELD) && !text.includes(WRITER)) continue;
    const scanned = scanFile(path.relative(rootDir, file), text);
    for (const finding of scanned.findings) findings.push(finding);
    for (const shape of scanned.ignored) ignored.push(shape);
    for (const claim of scanned.claims) claims.push(claim);
    for (const shape of scanned.appends) appends.push(shape);
    for (const call of scanned.descriptorCalls) descriptorCalls.push(call);
  }

  const problems = [];
  const matched = new Map();
  for (const finding of findings) {
    const entry = allow.find(
      (candidate) => candidate.file === finding.file && candidate.fn === finding.fn && candidate.stmt === finding.stmt
    );
    if (!entry) continue;
    matched.set(entry, (matched.get(entry) || 0) + 1);
    finding.allow = entry;
  }
  for (const entry of allow) {
    const hits = matched.get(entry) || 0;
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

  // RM2. Every call site states the figure it priced from. Read from the source rather than from the
  // type, so a claim hidden in a spread or a variable is the finding too.
  for (const claim of claims) {
    if (!claim.mode || claim.mode.stated.length === 0) claim.finding = "states no claim";
  }

  // RM3. Every allow-listed write says what it does with the movement. The three states are the
  // whole point of the rule: a write that appends, a primitive whose callers do, and a correction
  // that must not. A correction is the cheapest of the three to declare - a reason and nothing else -
  // because the state a future site should reach for when nothing moved must not be the expensive
  // one to write down.
  const unstatedAppends = [];
  const declared = { appends: 0, callers: 0, correction: 0 };
  const shapeFor = (file, fn) => appends.find((shape) => shape.file === file && shape.fn === fn);
  const states = (entry) =>
    [entry.appends !== undefined ? "appends" : null, entry.callers !== undefined ? "callers" : null, entry.correction !== undefined ? "correction" : null].filter(
      Boolean
    );
  for (const entry of allow) {
    const where = `${entry.file} in ${entry.fn}`;
    const named = states(entry);
    if (named.length !== 1) {
      unstatedAppends.push(
        `${where} declares ${named.length === 0 ? "none" : named.join(" and ")} of appends, callers or correction. An entry says what the write does with the movement: one state, so a reader is not left to infer it and a second state cannot quietly take over.`
      );
      continue;
    }
    const state = named[0];
    const own = shapeFor(entry.file, entry.fn);
    const ownKinds = own?.kinds ?? [];
    const ownHelpers = own?.helpers ?? [];
    const appendsNothing = ownKinds.length === 0 && ownHelpers.length === 0;
    if (state === "appends") {
      if (appendsNothing) {
        unstatedAppends.push(
          `${where} declares it appends a movement, and no append of a movement kind and no call to a known append helper is in that function. Either the append moved to a caller, which makes this a callers entry, or the append has gone, which is the defect this rule exists to find.`
        );
        continue;
      }
      const wanted = Array.isArray(entry.appends) ? entry.appends : [entry.appends];
      const missing = wanted.filter((kind) => kind !== true && !ownKinds.includes(kind));
      if (missing.length) {
        unstatedAppends.push(
          `${where} declares it appends ${missing.join(", ")} and the function appends ${ownKinds.length ? ownKinds.join(", ") : `through ${ownHelpers.join(", ")}`}. A kind the entry names that the site does not write is a claim about the log that the log does not support.`
        );
        continue;
      }
      declared.appends += 1;
      continue;
    }
    if (state === "callers") {
      if (!appendsNothing) {
        unstatedAppends.push(
          `${where} declares its callers append and it appends ${ownKinds.join(", ") || `through ${ownHelpers.join(", ")}`} itself. A site that appends its own movement is an appends entry: the declaration is what the write does, and this one does it here.`
        );
        continue;
      }
      const callers = Array.isArray(entry.callers) ? entry.callers : [];
      const appendsAt = Array.isArray(entry.appendsAt) ? entry.appendsAt : [];
      if (callers.length === 0) {
        unstatedAppends.push(`${where} declares callers and names none. A primitive with no caller is a write nobody reaches, and the entry says so by naming the callers it is claiming for.`);
        continue;
      }
      if (appendsAt.length === 0) {
        unstatedAppends.push(
          `${where} declares callers and names no appendsAt. The consumers are one claim and the function that logs the movement is the other: a descriptor can travel a frame or two before it is written, and the entry says which function appends for it.`
        );
        continue;
      }
      let broke = false;
      for (const site of appendsAt) {
        const [siteFile, siteFn] = String(site).split(":");
        if (!shapeFor(siteFile, siteFn)) {
          unstatedAppends.push(
            `${where} declares ${site} as where the movement is appended, and no append of a refund kind and no call to a known append helper is in ${siteFile} in ${siteFn}. The append this entry is claiming for is not there.`
          );
          broke = true;
        }
      }
      if (broke) continue;
      const derived = descriptorCalls.filter((call) => call.callee === entry.fn);
      const declaredSet = new Set(callers.map(String));
      const undeclared = derived.filter((call) => !declaredSet.has(`${call.file}:${call.fn}`));
      if (undeclared.length) {
        unstatedAppends.push(
          `${where} declares ${callers.length} caller(s) and ${undeclared.length} call site(s) of ${entry.fn} sit in a function the entry does not name: ${undeclared
            .map((call) => `${call.file}:${call.line} in ${call.fn}`)
            .join(", ")}. A caller of a primitive is where the append has to be, so an unnamed one is an append nobody has said exists.`
        );
        continue;
      }
      const unused = callers.filter((caller) => !derived.some((call) => `${call.file}:${call.fn}` === String(caller)));
      if (unused.length && DESCRIPTOR_WRITERS.has(entry.fn)) {
        unstatedAppends.push(
          `${where} declares ${unused.join(", ")} as a caller and no call site of ${entry.fn} is in it. The caller has gone, or its call has moved: re-read it and name the caller that is there.`
        );
        continue;
      }
      // The pairing: for a primitive whose call decides whether money moved, every append site says
      // which way it went and which kind it logs. The kind is checked against the kinds the function
      // actually appends, and the movement against `refund_settled`, which is the one kind that says
      // money came back.
      if (MONEY_PRIMITIVES.has(entry.fn)) {
        const money = Array.isArray(entry.money) ? entry.money : [];
        // The key is the call site, not the function: one function can call the primitive twice and
        // pass a different `moneyMoved` each time, and a function key cannot tell the two apart.
        //
        // The site is named by its ordinal among that function's calls to the primitive, not by its
        // line: a line moves whenever anything above it grows, so a line key has to be re-pointed by
        // hand every time the file is edited, and one was re-pointed at the wrong call. The ordinal is
        // resolved to the line here, so the comparison still reads that call's own arguments. An
        // ordinal survives a shift and does NOT survive a call inserted between two others, which is
        // why the missing/extra checks below carry it: a call inserted between two others makes a site
        // that no declaration names, and a call removed leaves a declaration naming no site.
        const calls = descriptorCalls.filter((call) => call.callee === entry.fn);
        const siteOf = (call) => {
          const sameFn = calls
            .filter((candidate) => candidate.file === call.file && candidate.fn === call.fn)
            .sort((a, b) => a.line - b.line);
          return `${call.file}:${call.fn}#${sameFn.indexOf(call) + 1}`;
        };
        const sites = calls.map(siteOf);
        const named = new Set(money.map((pair) => String(pair.at)));
        const missing = sites.filter((site) => !named.has(site));
        if (money.length === 0 || missing.length) {
          unstatedAppends.push(
            `${where} decides whether money moved and declares no movement for ${missing.length ? missing.join(", ") : "any call site"}. Each call site says whether its own call moved money and which kind the caller logs, because an append proves the log heard the write and this proves it heard the right thing.`
          );
          continue;
        }
        const extra = money.map((pair) => String(pair.at)).filter((site) => !sites.includes(site));
        if (extra.length) {
          unstatedAppends.push(
            `${where} declares ${extra.join(", ")} as a call site and no call to ${entry.fn} is there. The call has gone, or the function's calls have been renamed or moved: re-read it and name the call that is there.`
          );
          continue;
        }
        let broke = false;
        for (const pair of money) {
        const [pairFile, pairFn, pairOrdinal] = String(pair.at).split(/[:#]/);
        const sameFn = calls
          .filter((candidate) => candidate.file === pairFile && candidate.fn === pairFn)
          .sort((a, b) => a.line - b.line);
        const call = sameFn[Number(pairOrdinal) - 1];
          const shape = shapeFor(pairFile, pairFn);
          // A passthrough passes its own parameter and its callers decide, so the kinds are the ones
          // the append sites write rather than the ones this function does.
          if (pair.moves === "caller") {
            const sites = appendsAt.map((site) => {
              const [siteFile, siteFn] = String(site).split(":");
              return shapeFor(siteFile, siteFn)?.kinds ?? [];
            });
            const wantedCaller = Array.isArray(pair.kinds) ? pair.kinds : [];
            const absentCaller = wantedCaller.filter((kind) => !sites.every((kinds) => kinds.includes(kind)));
            if (call && call.movesArg !== "status") {
              unstatedAppends.push(
                `${where} declares ${pair.at} decides its movement at its callers and that call passes ${String(call.movesArg)}, so the decision is here and not below. A passthrough passes its parameter; a literal is this site's own answer.`
              );
              broke = true;
              continue;
            }
            if (absentCaller.length) {
              unstatedAppends.push(
                `${where} declares ${pair.at} logs ${absentCaller.join(", ")} at its callers and not every append site writes ${absentCaller.join(", ")}.`
              );
              broke = true;
              continue;
            }
            continue;
          }
          if (call && pair.moves !== call.movesArg) {
            unstatedAppends.push(
              `${where} declares ${pair.at} as ${JSON.stringify(pair.moves)} and that call passes ${JSON.stringify(call.movesArg)}. The key is the call site, so the declaration has to match what the call itself says about money moving.`
            );
            broke = true;
            continue;
          }
          const kinds = shape?.kinds ?? [];
          const wanted = Array.isArray(pair.kinds) ? pair.kinds : [];
          const absent = wanted.filter((kind) => !kinds.includes(kind));
          if (absent.length) {
            unstatedAppends.push(
              `${where} declares ${pair.at} logs ${absent.join(", ")} and that function logs ${kinds.length ? kinds.join(", ") : "no refund kind"}. A kind the entry names that the site does not write is a claim the log does not support.`
            );
            broke = true;
            continue;
          }
          if (pair.moves === true && !kinds.includes("refund_settled")) {
            unstatedAppends.push(
              `${where} declares ${pair.at} moves money and that function appends no refund_settled. Money that moved is the one fact a refund_settled carries, and a write that raises the column without it leaves the fold behind the column.`
            );
            broke = true;
            continue;
          }
          if (pair.moves === false && kinds.includes("refund_settled") && !pair.other) {
            unstatedAppends.push(
              `${where} declares ${pair.at} a reservation - no money moved - and that function appends refund_settled. A settlement for a write that moved nothing tells the fold money came back that did not.`
            );
            broke = true;
            continue;
          }
          if (pair.other && (typeof pair.other !== "string" || pair.other.trim().length < 40)) {
            unstatedAppends.push(
              `${where} declares another append at ${pair.at} and gives no reason of its own. A function can log two facts and only one of them is this write's; the sentence is what says which, and a bare flag would let a settlement hide behind it.`
            );
            broke = true;
            continue;
          }
          if (pair.moves === "status" && !(kinds.includes("refund_settled") && kinds.includes("refund_committed"))) {
            unstatedAppends.push(
              `${where} declares ${pair.at} decides its kind from the status, and that function does not append both refund_settled and refund_committed. One arm of the decision has lost its append.`
            );
            broke = true;
          }
        }
        if (broke) continue;
        declared.money = (declared.money ?? 0) + money.length;
      }
      declared.callers += 1;
      continue;
    }
    // A correction moves no money, so the state is cheap to declare and an append there is the
    // finding: the log would say money moved on a write that put a drifted column back.
    if (typeof entry.correction !== "string" || entry.correction.trim().length < 40) {
      unstatedAppends.push(
        `${where} declares a correction and gives no reason of its own. The reason is the whole declaration here: a reader has to be able to tell a correction from a write nobody thought about, and this is the sentence that does it.`
      );
      continue;
    }
    if (!appendsNothing) {
      unstatedAppends.push(
        `${where} declares a correction and appends ${ownKinds.join(", ") || `through ${ownHelpers.join(", ")}`}. A correction moves no money, so an append here records a movement that never happened - the one thing this state exists to forbid.`
      );
      continue;
    }
    declared.correction += 1;
  }

  // The positive control. A walk that read no write of the column found nothing because it looked
  // nowhere, not because the tree is clean - the same defect as an aggregate over a collection that
  // does not exist. It is a statement about the real tree, so a fixture scan reports its own count.
  const unstatedClaims = claims.filter((claim) => claim.finding === "states no claim");
  const emptyWalk = realTree && findings.length === 0;

  return {
    findings,
    allow,
    problems,
    ignored,
    claims,
    unstatedClaims,
    unstatedAppends,
    declared,
    appends,
    descriptorCalls,
    emptyWalk,
    realTree,
    files: files.length,
  };
}

function report(result, { strict = false, json = false } = {}) {
  const unlisted = result.findings.filter((finding) => !finding.allow);
  const listed = result.findings.filter((finding) => finding.allow);
  if (json) {
    console.log(
      JSON.stringify(
        {
          found: result.findings.length,
          allowListed: listed.length,
          unlisted: unlisted.length,
          ignored: result.ignored ?? [],
          claimSites: result.claims.length,
          unstatedClaims: result.unstatedClaims.length,
          declared: result.declared ?? {},
          unstatedAppends: (result.unstatedAppends ?? []).length,
          emptyWalk: result.emptyWalk,
          problems: result.problems,
          findings: result.findings,
          claims: result.claims,
        },
        null,
        2
      )
    );
  } else {
    for (const finding of result.findings) {
      const where = `${finding.file}:${finding.line} in ${finding.fn} (${finding.how})`;
      if (finding.allow) {
        console.log(`  allow-listed  ${where}`);
      } else {
        console.log(`  UNLISTED      ${where}`);
        console.log(`      ${finding.stmt.slice(0, 200)}`);
        console.log(`      an entry declares one of three things: appends (the kinds this statement appends),`);
        console.log(`      callers with appendsAt (functions elsewhere that append), or correction (why no money moved)`);
      }
    }
    for (const claim of result.claims) {
      const where = `${claim.file}:${claim.line} in ${claim.fn}`;
      if (claim.finding === "states no claim") {
        console.log(`  NO CLAIM    ${where} calls ${WRITER} without expectMinor`);
      } else {
        console.log(`  claiming    ${where} (${claim.mode.stated.join(", ")})`);
      }
    }
    for (const problem of result.problems) console.log(`  PROBLEM  ${problem}`);
    for (const unstated of result.unstatedAppends ?? []) console.log(`  NO MOVEMENT  ${unstated}`);
    if (result.declared) {
      console.log(
        `movements declared: ${result.declared.appends} appends, ${result.declared.callers} with appending callers, ` +
          `${result.declared.correction} correction(s), ${result.declared.money ?? 0} movement pairing(s), ` +
          `${(result.unstatedAppends ?? []).length} unstated`
      );
    }
    console.log(
      `orders.refundedMinor writes: ${result.findings.length} found, ${listed.length} allow-listed, ${unlisted.length} unlisted`
    );
    if (result.ignored?.length) {
      console.log(`not writes (out of scope by the rule): ${result.ignored.length} returned view, query or result`);
    }
    // The scope, printed on every run: a clean count over a population this walk never read is the
    // defect the file exists to find, so what it walked and what it skipped are both said.
    console.log(
      `scope: ${result.realTree ? "real tree" : "not the real tree"}, ${result.files} file(s) read, ` +
        `${result.findings.length} statement(s) walked, ${result.claims.length} ${WRITER} call site(s), ` +
        `${result.unstatedClaims.length} with no claim stated`
    );
  }
  if (result.emptyWalk) {
    console.log(
      `  PROBLEM  the walk found no write of orders.${FIELD} at all. That is a broken root, a rename or a filter, not a clean tree: the column has writes in it.`
    );
    return 1;
  }
  if (result.problems.length) return 1;
  if (strict && (unlisted.length || result.unstatedClaims.length)) return 1;
  // A call site with no claim mode is a finding at any run, not only under --strict: the writer's
  // whole argument is that the claim is stated, and a site that states neither has silently taken
  // the weaker of the two behaviours.
  if (result.unstatedClaims.length) return 1;
  // A write that does not say what it does with the movement is a finding at any run, not only under
  // --strict: the state is one word beside the entry, and a census that only held it under a flag
  // would let the next writer arrive with nothing said.
  if ((result.unstatedAppends ?? []).length) return 1;
  return 0;
}

module.exports = {
  scan,
  scanFile,
  report,
  ALLOW,
  DEFAULT_ROOTS,
  FIELD,
  WRITER,
  RULE,
  CLAIM_RULE,
  DECLARATION_RULE,
  APPEND_HELPERS,
  MOVEMENT_KINDS,
  DESCRIPTOR_WRITERS,
  MONEY_PRIMITIVES,
  MODEL,
  WRITE_CALLEES,
  WRITE_KEYS,
  PATCH_HELPERS,
  CLAIM_KEYS,
};

if (require.main === module) {
  const argv = process.argv.slice(2);
  const result = scan({ realTree: true });
  process.exit(report(result, { strict: argv.includes("--strict"), json: argv.includes("--json") }));
}
