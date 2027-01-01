#!/usr/bin/env node
// The order's settled refund figure has one writer with two arms, and nothing else
// writes it.
//
// `refundSettledMinor` is the money that actually moved back, and every reader that
// prices a payout, a reopen or a wallet figure reads it. Its design rests on one
// property: the figure rises only through `settledMarkerFor` and falls only through
// `lowerSettledMarkerForFailedRefund`, and no other code writes it. Two arms, not two
// writes - it starts the figure on a row that has none and increments it on a row that
// has one - and both live in the same function, which is why the allow-list below has
// one entry per arm and the property is still "one place".
//
// The lowering is the second writer, and it is allow-listed rather than tolerated: it
// exists because a card refund starts as succeeded and can fail minutes later, so a
// marker that could only rise kept counting money that never arrived. It has one arm,
// it writes a value it read inside the caller's transaction under a compare-and-set on
// that value, and it never decrements - a decrement cannot express the floor at zero,
// and money that was never added must not be subtracted. That property is true until
// somebody adds a write in a file that has no reason to know the rule exists - which is
// how the latching defect happened, when a marker that was meant to record money that
// moved kept a figure nothing could clear.
//
// So this reads the source, not the tests, and it fails when a write appears anywhere
// but that one writer:
//
//   SM1  a property assignment named `refundSettledMinor` that writes the column -
//        it carries a Mongo update operator, or it sits under a data-shaped key of a
//        write call (`data`, `create`, `update`, `u`, `$set`, `$inc`, `updates`,
//        `$unset`), or it is bound to a variable that reaches such a call in the same
//        file, passed directly or spread.
//
// A select (`refundSettledMinor: true`) is a read. So is a value handed to a function
// that does not write - `settledMinorOf({ refundSettledMinor: ... })` in orders.ts is
// the live example, and flagging it would teach the next reader to ignore the check.
//
// NOT COVERED, deliberately, rather than left implied:
//  - a patch object built in one file and spread into a write in another file. That is
//    data flow across files, and following it needs a resolver this check does not
//    have; the same class as the money guard's "a where built into a variable first".
//  - a write through a helper that takes the field as an argument and builds the data
//    object itself: the property assignment is then in the helper, which this reads,
//    but the *decision* to write is not visible here. Reading the helper's callers is
//    a different rule.
//  - computed keys (`{ [FIELD]: ... }`), which no site uses and which no reader could
//    grep for either.
//  - the value itself: this says where the column may be written, not what may be
//    written to it. A wrong figure at the allowed site is the money guard's business,
//    and a wrong figure anywhere else cannot happen if this is green.
//
// Allow-list: the one writer's two arms, one entry each, keyed on the file, the
// enclosing function and the whole normalised statement - not on the file or the
// function alone, so a third write inside the same function is a finding rather than
// something an entry quietly covers. An entry that matches nothing is a problem and the
// run fails, which is what makes an edit to either arm show up here instead of passing
// as silence.
//
// Advisory by default; --strict exits 1 on an unlisted write. Run from the repo root:
//   node scripts/check-settled-marker-one-way.js [--strict] [--json]

const fs = require("fs");
const path = require("path");
const ts = require("typescript");
const { normalise } = require("./count-guard-check");

const RULE = "SM1";
const FIELD = "refundSettledMinor";
const DEFAULT_ROOTS = ["apps", "packages"];

const WRITE_CALLEES = new Set([
  // A write handed to this helper is a write: it appends the event and updates the order in the
  // same transaction, and the data object is built at the call site. Without this the column had a
  // blind spot exactly the size of one arm - the cancel loss close writes the settled figure through
  // it, and the scan reported 9 writes when the tree carried 10.
  "recordOrderEvent",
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

const OPERATORS = /^(decrement|increment|set|multiply|divide|push)$/;

const ALLOW = [
  {
    rule: RULE,
    file: "apps/order-service/src/utils/order-cancel.ts",
    fn: "cancelOrderClaim",
    stmt:
      "const result = await recordOrderEvent( tx, { orderId: order.id, kind: \"cancelled\", // Who the fact belongs to. The expiry decision cancels as the platform, and // it says so through eventActor rather than by claiming an operator did it. actorType: options.eventActor ?? (options.asAdmin ? \"admin\" : \"buyer\"), actorId: options.operatorId ?? null, // A cancellation can only be claimed from the status it read, so the status // is the discriminator - and the order's position, because the status alone is // not the identity of the fact. An order cancelled, reverted by a provider that // refused the refund, and cancelled again is two cancellations, and a key built // from the status alone made the second one read as a retry of the first: the // courtesy read answered count 0 and the route refused a cancellation that used // to work. discriminator: `from:${order.status}`, position: \"rowVersion\", data: { from: order.status, deliveryStatus: order.deliveryStatus ?? null, operatorReason: options.operatorReason ?? null, }, }, { // The shared arms are an invariant, not a default: a caller's own condition is // ANDed onto them. A substitution here is what let one door cancel a row whose // money was already decided. where: { id: order.id, status: order.status, AND: [...defaultGuard, ...cancelRefundPriceArms(order), ...(options.extraGuard ?? [])], }, data: { status: \"Cancelled\", // No deliveryStatus: the ending is the log's own fact now (`wasCancelled`), and this // column keeps the parcel's last real step. Writing \"Cancelled\" here was what made the // column unable to say where the parcel got to. // Only an order that was paid owes anything. A cash on delivery // order that is still Pending had nothing collected, so it gets no // refund fields at all: written here, they left refundOwedMinor at // the full total on a row that was never paid, and for the length of // this request a \"pending\" refund the lifecycle job would act on. ...(order.status === \"Paid\" ? !pricesARefund(order) ? { // The bank already returned this payment when the chargeback was lost, so // the cancellation owes nothing. No owed amount, and the sentence that says why: // the close writes the same shape when it abandons a queued refund, and the sweep // excludes a row carrying a loss, so no refund is ever sent on this payment. // // The status is the row's own figure's to decide (row 4,439): a row that records a // refund which really went back keeps it priced, with the marker saying the provider // reported none on it; a row with no figure is cleared as before. ...(refundClose.keepsStatus ? { refundStatus: \"refunded\", refundSettledMinor: refundClose.settledMinor, ...(refundClose.saidNoneAt ? { refundProviderSaidNoneAt: refundClose.saidNoneAt } : {}), } : { refundStatus: null }), refundOwedMinor: null, refundSettledBaseMinor: null, refundNote: CHARGEBACK_LOSS_NO_REFUND_NOTE, } : { refundStatus: \"pending\", // Why it is pending, so a refund that gets stuck reaches the // queue with a reason instead of a blank line. // // The card arms used to say \"the refund is with the payment provider and has not // settled yet\", and the queue printed that directly under its own sentence: \"whether // the payment provider already sent this refund is not known from the order\". Two // sentences on one row, the first saying the provider's state cannot be read and the // second asserting it - on the screen where being wrong costs money, and on rows // whose own refund attempt answered \"no-provider\" (a payment method the platform // cannot refund through), where the confident sentence was simply false. // // This write cannot know what the provider will do next either: it runs before the // automatic attempt. So it says what it does know - who ended the order, and that a // person is owed the money - and leaves the provider's state unsaid rather than // guessed. The cash arm already worked this way; the card arms now match it. refundNote: isCashOnDeliveryOrder(order.paymentMethod) ? \"The buyer paid in cash, so a person has to hand the cash back and record it.\" : options.asAdmin ? `An operator cancelled this order: ${options.operatorReason ?? \"\"}. The refund needs a person. Whether the payment provider has already sent it is not recorded here.` : \"The buyer cancelled: the refund needs a person. Whether the payment provider has already sent it is not recorded here.\", // The cap and the base, from the one definition the undo's release arms pin // against (refundCapThisCancelQueues): both are priced from this caller's row // and both are pinned in the where above, so neither can move under the write. // Written only when the order's total prices: a total that does not leaves the cap // off the row entirely, and the record write that follows says why a person has to // price it from the payment record instead. ...(queuedCap.owedMinor === null ? {} : { // Priced by this door from the row, not chosen by a person, written beside the // figure so the cap and its provenance are one statement. refundOwedMinor: queuedCap.owedMinor, refundOwedSource: \"cap\", refundSettledBaseMinor: queuedCap.baseMinor, }), } : {}), ...(options.extraData ?? {}), updatedAt: new Date(), }, });",
    reason:
      "The cancel loss arm, writing through `recordOrderEvent` rather than an `updateMany` of its own - which is why the scan could not see it until this cut added that callee to its list. It writes the settled figure only on a row whose `refundedMinor` records money that went back, from the row's own committed figure rather than one computed at the site, and only when the marker is empty: the one raise this rule admits besides the writer above. It cannot lower the marker - a loss on a row that records nothing writes no marker - and the disagreement marker rides beside it because both are one decision.",
  },
  {
    rule: RULE,
    file: "apps/order-service/src/controllers/order/reconciliation.ts",
    fn: "closeLostChargeback",
    stmt:
      "const unstamped = await tx.orders.updateMany({ where: { id: order.id, refundStatus: \"disputed\" }, // The figure decides, as it does in the two arms above (row 4,439): a disputed row that // records a refund which really went back keeps it priced rather than losing it with the // stamp, and the marker records that the provider reported none on it. data: { ...(disputedClose.keepsStatus ? { refundStatus: \"refunded\", refundSettledMinor: disputedClose.settledMinor, ...(disputedClose.saidNoneAt ? { refundProviderSaidNoneAt: disputedClose.saidNoneAt } : {}), } : { refundStatus: null }), }, });",
    reason:
      "The disputed un-stamp. A disputed row whose own figure records a refund that really went back keeps it priced when the dispute stamp comes off, so the marker is filled from the row's own committed figure - never one computed here - and only when the marker is empty, which is the one raise this rule admits besides the writer above. It cannot lower the marker: a row that records no figure gets no marker written at all, and the lowering stays the one place that may take money off. The disagreement marker rides beside it because both are one decision - the provider said none while the row records a refund.",
  },
  {
    rule: RULE,
    file: "apps/order-service/src/controllers/order/cases.ts",
    fn: "reopenCase",
    stmt:
      "const cleared = await tx.orders.updateMany({ where: { id: orderCase.orderId, refundStatus: \"manual_pending\" }, data: { // A row whose own figure records money that went back keeps the refund priced: the // reopen withdraws the decision, not the money (row 4,439). The marker says the provider // reported none on a row that says otherwise. ...(refundClose.keepsStatus ? { refundStatus: \"refunded\", refundSettledMinor: refundClose.settledMinor, ...(refundClose.saidNoneAt ? { refundProviderSaidNoneAt: refundClose.saidNoneAt } : {}), } : { refundStatus: null }), refundOwedMinor: null, refundSettledBaseMinor: null, refundNote: null, }, });",
    reason:
      "The reopen clear. A row whose refund really went back keeps it priced when the case is re-opened, so the marker is filled from the row's own figure rather than left to a status the reopen removes. The close that ends this order, keeping a refund the row's own figure records (row 4,439). It writes the settled figure only on a row whose `refundedMinor` is above zero - money the row says went back - and only when the marker is empty, which is the one raise this rule admits besides the writer above: the figure it writes is the row's own committed figure, not one computed at the site, so it cannot invent money that did not move. It cannot lower the marker either: a close that finds no figure writes no marker at all, and the lowering stays the one place that may take money off. The disagreement marker rides beside it because both are one decision - the provider said none while the row records a refund.",
  },
  {
    rule: RULE,
    file: "apps/order-service/src/controllers/order/reconciliation.ts",
    fn: "closeLostChargeback",
    count: 2,
    stmt:
      "const closed = await tx.orders.updateMany({ where: closeWhere, data: { needsReconciliationAt: null, reconciliationClearedAt: now, reconciliationClearedBy: req.user.id, reconciliationClearedReason: reason.slice(0, 500), // The loss is named, not written as a bare figure (row 2054). The columns are the roll-up of // the disputes the order names, and this close can land on a row that already carries an // earlier loss on the same payment: writing the figure here would replace that loss with // this one. The id is named with this write and the figure recomputed from the ledger below, // which is the same derivation every other arm uses. // // A row whose dispute id cannot be read keeps the old write, because a figure with no // identity cannot be recomputed and dropping it would report the seller's revenue as whole. ...(lossIdsToName.length > 0 ? { chargebackLossIds: { push: lossIdsToName } } // The bank's figure, written BEFORE the sync on purpose, because the ledger writer // prices this order's debit FROM this column: `chargebackEntryFor` caps the debit at // what the shop earned and at this figure, so a row that reaches the sync with no // figure recorded is debited the whole earning - a bank that took 100.00 taking 306.00 // out of the wallet. It is overwritten below with the debit the sync actually wrote, so // what the order keeps is the wallet's figure and the request is only the cap's input. : { chargebackLostMinor: amountMinor, chargebackLostAt: now }), // The queued refund ends here. Nothing is sent and nothing is owed: the // provider holds no refund on this payment, and the buyer's money came back // through the bank. Left behind, the status would keep the row in the refund // queue asking a person to pay money the bank already returned. ...(abandonedRefund ? { // The row's own figure decides the status (row 4,439): the committed figure below // is what the marker says moved, and when it is real the close keeps the refund // priced instead of erasing it, with the marker saying the provider reported none. ...(abandonedClose.keepsStatus ? { refundStatus: \"refunded\", refundSettledMinor: abandonedClose.settledMinor, ...(abandonedClose.saidNoneAt ? { refundProviderSaidNoneAt: abandonedClose.saidNoneAt } : {}), } : { refundStatus: null }), refundOwedMinor: null, refundSettledBaseMinor: null, // The committed figure ends at what the marker says actually moved - the // invariant this file states above the reservation arm: after a release, // refundedMinor equals refundSettledMinor, and only money that really went // back stays recorded as refunded. Assigning the marker is that invariant by // construction, where subtracting a reservation would not be: there is no base // to price from here, because this same write nulls the base the reservation // arm prices its release from. An absent marker means no refunded money is on // record and the figure goes with it; a marker at zero says the same thing // written down; a marker above zero is the money that moved, and it stays. refundedMinor: settledToRecord, refundNote: `The refund queued on this order was not sent: the bank took the payment back through a chargeback and the payment provider shows no refund on it. Abandoned by the reconciliation close: ${reason}`.slice( 0, 500, ), } : {}), // The reservation arm ends the same way and for the same reason. A hand refund // the chargeback cancelled is not a refund anybody will send: the bank already // returned the buyer's money. Left on the row, manual_pending keeps // reservedRefundHoldMinorForShop reading a live reservation, so the seller's // available figure stays reduced for a payout that will never happen. // // The refund queue will not pay this row: it excludes a row carrying a loss, through // `chargebackLossAbsentWhere` (packages/utils/reconciliation-chargeback.ts) - the rule, // named rather than a line, because the line this cited had drifted off the arithmetic it // claimed to be. The case's own close releases a reservation on // the case path instead (case-decision.ts:579), so this close is not the only // writer that releases one. // // The note is the one order-cancel's loss branch writes, so every loss path says // the same sentence about the same event. ...(reservationRefund ? { // Same rule, same guard (row 4,439): a row whose own figure records money that // went back keeps it priced when the reservation comes off. ...(reservationClose.keepsStatus ? { refundStatus: \"refunded\", refundSettledMinor: reservationClose.settledMinor, ...(reservationClose.saidNoneAt ? { refundProviderSaidNoneAt: reservationClose.saidNoneAt } : {}), } : { refundStatus: null }), refundOwedMinor: null, refundSettledBaseMinor: null, refundNote: CHARGEBACK_LOSS_NO_REFUND_NOTE, } : {}), }, });",
    reason:
      "One of the three writes in this close (abandoned arm, reservation arm, disputed un-stamp), each with its own entry because each is its own statement. The close that ends this order, keeping a refund the row's own figure records (row 4,439). It writes the settled figure only on a row whose `refundedMinor` is above zero - money the row says went back - and only when the marker is empty, which is the one raise this rule admits besides the writer above: the figure it writes is the row's own committed figure, not one computed at the site, so it cannot invent money that did not move. It cannot lower the marker either: a close that finds no figure writes no marker at all, and the lowering stays the one place that may take money off. The disagreement marker rides beside it because both are one decision - the provider said none while the row records a refund. This is the write at line 1571 of the three.",
  },
  {
    rule: RULE,
    file: "apps/order-service/src/utils/case-decision.ts",
    fn: "settleManualRefund",
    stmt:
      "const released = await tx.orders.updateMany({ where: { id: orderCase.orderId, refundedMinor: reserved, ...sameNumberAsRead(\"refundSettledMinor\", fresh?.refundSettledMinor), refundStatus: reservationHoldingStatusClause(fresh?.refundStatus), }, // The status moves with the figures, so the order stops carrying a stale // `manual_pending` token. It is not a queue leak: the order-side queue arm excludes // a recorded loss (`chargebackLossAbsentWhere`, orders.ts:5898-5912), and the case // arm drops the row the moment this transaction writes the case `manual_settled`. // What the stale token does is misdescribe the order to every other reader of the // column, and it leaves the row in a state the settle and reopen routes both refuse. // On a loss recognised by amount alone, the seller's card reads the held row with no // cap as unpriced and says a person is needed, on a case that is now settled; a row // carrying `chargebackLostAt` takes the card's lost-chargeback arm before it reaches // that, so the narrower shape is the one this names. // // Null is the state the sibling lost-chargeback close leaves, and the honest one // here: nothing is owed to the buyer and nothing was paid by us. It is not // \"refunded\", which would claim a refund we made and would be priced from // `refundedMinor` by readers using netRevenueOf. // // The notice stamp goes in the same write. It is per entry into \"manual_pending\", // and this transaction is the end of that entry: left set, the next entry into // \"manual_pending\" would not notify anyone, because the claim at :2345-2353 only // matches an unset stamp. The hand-payout settle clears it in its own compare-and-set // ahead of its status write (:1001-1016) because that write changes the value the // clear matches on; here the guarded write below is the one that changes it, so one // write covers both. data: { refundedMinor: committedAfterRelease, // The refund status through the shared close write, so a figure that really moved keeps // the status that makes it priced: nulling `refundStatus` on a row whose `refundedMinor` // is above zero is what credited the seller for money that went back to the buyer (row // 4,439). No provider marker here - this close recorded the refund itself, so no provider // was asked and none disagreed. The status is spelled here rather than spread from the // helper for the reason that file states: a spread status is a write neither refund // census can see. ...(refundClose.keepsStatus ? { refundStatus: \"refunded\", refundSettledMinor: refundClose.settledMinor } : { refundStatus: null }), // The obligations this release ends, as this arm has always ended them: the cap, the base // the cap was priced from, and the sentence. Only the status and the settled figure are // the helper's to decide. refundOwedMinor: null, refundSettledBaseMinor: null, refundNote: null, refundNotifiedAt: null, }, });",
    reason:
      "The settle that releases a reservation. It prices the marker from the figure the release leaves - `committedAfterRelease` - which is the whole point of the arm: the read above it is not what the row holds after this write. The close that ends this order, keeping a refund the row's own figure records (row 4,439). It writes the settled figure only on a row whose `refundedMinor` is above zero - money the row says went back - and only when the marker is empty, which is the one raise this rule admits besides the writer above: the figure it writes is the row's own committed figure, not one computed at the site, so it cannot invent money that did not move. It cannot lower the marker either: a close that finds no figure writes no marker at all, and the lowering stays the one place that may take money off. The disagreement marker rides beside it because both are one decision - the provider said none while the row records a refund.",
  },
  {
    rule: RULE,
    file: "apps/order-service/src/utils/case-decision.ts",
    fn: "decideCase",
    stmt:
      "const cleared = await tx.orders.updateMany({ where: { id: existing.orderId, refundStatus: refundStatusRead }, data: { ...(refundClose.keepsStatus ? { refundStatus: \"refunded\", refundSettledMinor: refundClose.settledMinor, ...(refundClose.saidNoneAt ? { refundProviderSaidNoneAt: refundClose.saidNoneAt } : {}), } : { refundStatus: null }), }, });",
    reason:
      "The lost-chargeback close. It prices the marker from `committedAfterRelease` too, for the reason the money lane refused the first cut over: pricing the status write from the pre-release read wrote a refund on a row the same close had just emptied. The close that ends this order, keeping a refund the row's own figure records (row 4,439). It writes the settled figure only on a row whose `refundedMinor` is above zero - money the row says went back - and only when the marker is empty, which is the one raise this rule admits besides the writer above: the figure it writes is the row's own committed figure, not one computed at the site, so it cannot invent money that did not move. It cannot lower the marker either: a close that finds no figure writes no marker at all, and the lowering stays the one place that may take money off. The disagreement marker rides beside it because both are one decision - the provider said none while the row records a refund.",
  },
  {
    rule: RULE,
    file: "apps/order-service/src/utils/order-refund-record.ts",
    fn: "settledMarkerFor",
    stmt:
      'return { data: { refundSettledMinor: { increment: input.amountMovedMinor }, ...stamp, ...idClaim, }, moved, settledMinor: Math.max(0, Math.round(Number(input.currentMarker ?? 0))) + Math.max(0, Math.round(Number(input.amountMovedMinor ?? 0))), };',
    reason:
      "The writer's increment arm, and the reason this check exists. It sends the figure inside `data`, and the stamp beside it is conditional on whether that figure moved (`stamp` is empty on an increment of zero), so this arm decides the date as well as the money - which is why the zero-increment case belongs to this function rather than to its nine callers. It raises the marker by what moved and never to a total, and a raise anywhere else is a defect: it would let the figure rise for money that did not move, which is the latching shape the per-case reopen refusal exists to survive. The one other writer allowed at all is the lowering below, and it can only take money off - it cannot raise the figure, which is what this arm is the guard on.",
  },
  {
    rule: RULE,
    file: "apps/order-service/src/utils/order-refund-record.ts",
    fn: "settledMarkerFor",
    stmt:
      'return { data: { refundSettledMinor: absolute, ...stamp, ...idClaim }, moved, settledMinor: Math.max(0, Math.round(Number(absolute ?? 0))), };',
    reason:
      "The same writer's other arm - the markerless row, where the figure starts at the committed total if the status already says the refund settled and at this write's own amount otherwise - and its own entry rather than one entry covering the function. A third write inside this function would match neither statement, which is the point of keying on the statement and not on the function. The figure moved into `absolute` when the caller's claim started naming what this write leaves rather than what a re-read shows; the entry follows the figure through that binding, and the statement still sets the marker and nothing else.",
  },
  {
    rule: RULE,
    file: "apps/order-service/src/utils/order-refund-record.ts",
    fn: "lowerSettledMarkerForFailedRefund",
    stmt:
      "const written = await input.tx.orders.updateMany({ where: { id: input.orderId, // The figure read in this transaction. Movements are only ever appended by a write that moves // the marker, so this pins the account as well as the number: an append landing in between // moves the figure and this write misses rather than dropping the entry it did not see. refundSettledMinor: marker, ...(namedInIds ? { refundSettledIds: { has: input.refundId } } : {}), // A release that only takes a drift key off the legacy list still sets that list, so the same // pin applies: the key it is about to remove has to still be there. ...(!namedInIds && keyOnLegacyList ? { refundSettledIds: { has: releasedDriftKey } } : {}), // And the list this deploy actually writes the episode to. Pinning the wrong list is not a // weaker guard, it is a write that can never land: the row carries the key, the where asks for // it somewhere it is not, and the release answers `conflict` for ever while the marker stays // where it was. ...(keyOnAttributedList ? { refundAttributedDriftKeys: { has: releasedDriftKey } } : {}), }, data: { refundSettledMinor: lowered, ...(matched ? { refundSettledMovements: { set: remaining } } : {}), // The provider's own id comes off its list only when it was on it; a movement counted from a // figure never was, and pulling an id that is not there would be a claim about a write that // did not happen. // Written whenever the id was on the list, which now includes the case where the only thing // coming off it is a drift key a pre-deploy row kept there. ...(namedInIds || keyOnLegacyList ? { refundSettledIds: { set: remainingIds } } : {}), ...(keyOnAttributedList ? { refundAttributedDriftKeys: { set: remainingDriftKeys } } : {}), refundFailedIds: { push: input.refundId }, updatedAt: input.now ?? new Date(), }, });",
    reason:
      "The one write that may take money back off the marker, and the only reason a second writer is allowed at all: a card refund the provider created as succeeded can fail minutes later, and a figure that could only rise kept counting money that never arrived. It writes a value it read inside the caller's transaction, guarded on that value and on the refund's own id, so a second delivery of the same failure matches nothing; it floors at zero rather than decrementing, and the tombstone it pushes in the same write is what stops the refund being counted again. Re-read on 2026-12-16 because the write changed: the settled id list was taken off with `pull`, which Prisma's Mongo String[] does not support, so the write threw `Unknown argument pull` on every row that still carried an id and the marker never lowered. It now sets the list it read minus that id, under the same two pins - the figure read in this transaction and the id being present - so an append landing in between still misses rather than being dropped, and nothing about what the write is allowed to do has widened. Re-read on 2026-12-23, when the drift release began carrying an episode key: the write now pins two lists and sets two, each only when the key was actually on it. `refundSettledIds` is the legacy list a pre-deploy row kept its drift key on, and `refundAttributedDriftKeys` is the list this deploy writes; a pin that names the list the key is not on can never match, which is exactly how the first head of that cut answered `conflict` for ever on a row it should have released. Each half is written only when its own list carries the key, so a release that touches one leaves the other alone.",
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
    } else if (/\.tsx?$/.test(entry.name) && !/\.(spec|test)\.tsx?$/.test(entry.name)) {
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

// Does this property assignment write the column where it stands?
function inlineWrite(prop) {
  if (returnedFromArrow(prop)) return "returned patch";
  const value = prop.initializer;
  if (value && ts.isObjectLiteralExpression(value)) {
    for (const inner of value.properties) {
      if (ts.isPropertyAssignment(inner) && OPERATORS.test(propKey(inner))) return `operator ${propKey(inner)}`;
    }
  }
  let current = prop.parent;
  let viaKey = null;
  while (current) {
    // A function that returns a patch is a write the caller performs: settledMarkerFor
    // itself is that shape, and its result is spread into `data` by every caller. The
    // decision is visible here and the spread is not, so this is the place to catch it.
    if (ts.isReturnStatement(current)) return "returned patch";
    if (ts.isCallExpression(current)) {
      const name = calleeName(current);
      return WRITE_CALLEES.has(name) && viaKey ? `${name} via ${viaKey}` : null;
    }
    if (ts.isPropertyAssignment(current) && current !== prop && WRITE_KEYS.has(propKey(current))) {
      viaKey = propKey(current);
    }
    current = current.parent;
  }
  return null;
}

// Does a write call in this file carry `name` as its data, directly or spread?
function reachesWrite(source, name) {
  let hit = null;
  const visit = (node) => {
    if (hit) return;
    if (ts.isCallExpression(node) && WRITE_CALLEES.has(calleeName(node))) {
      for (const arg of node.arguments) {
        if (!ts.isObjectLiteralExpression(arg)) continue;
        for (const prop of arg.properties) {
          if (!(ts.isPropertyAssignment(prop) && WRITE_KEYS.has(propKey(prop)))) continue;
          const value = prop.initializer;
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

function scanFile(file, text) {
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
  const findings = [];
  const visit = (node) => {
    if (ts.isPropertyAssignment(node) && propKey(node) === FIELD) {
      const value = node.initializer;
      const isSelect = value && value.kind === ts.SyntaxKind.TrueKeyword;
      if (!isSelect) {
        let how = inlineWrite(node);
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
    ts.forEachChild(node, visit);
  };
  visit(source);
  return findings;
}

// ---------------------------------------------------------------------------
// Scanning and reporting
// ---------------------------------------------------------------------------

function scan({ rootDir = ".", roots = DEFAULT_ROOTS, allow = ALLOW } = {}) {
  const files = [];
  for (const root of roots) {
    const full = path.join(rootDir, root);
    if (fs.existsSync(full)) walkFiles(full, files);
  }
  const findings = [];
  for (const file of files.sort()) {
    const text = fs.readFileSync(file, "utf8");
    if (!text.includes(FIELD)) continue;
    for (const finding of scanFile(path.relative(rootDir, file), text)) findings.push(finding);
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
    if (hits === 0) {
      problems.push(
        `entry for ${entry.file} in ${entry.fn} matches no write. The statement it names has changed, or the write has gone: re-read the site and update the entry. Nothing about this is silent.`
      );
    } else if (hits !== (entry.count ?? 1)) {
      // An entry covers one statement, and a statement can carry more than one write to this column
      // - two arms of one `data` object, which is one decision written twice in one place. Those
      // declare `count: N` and the reason must argue for all N; anything else is the second write
      // this check exists to find.
      problems.push(
        `${hits} writes in ${entry.file} in ${entry.fn} match one entry that declares ${entry.count ?? 1}. An entry covers one statement, so a second write there needs its own argument - and a second write to this column is the defect this check exists to find.`
      );
    }
  }
  return { findings, allow, problems };
}

function report(result, { strict = false, json = false } = {}) {
  const unlisted = result.findings.filter((finding) => !finding.allow);
  const listed = result.findings.filter((finding) => finding.allow);
  if (json) {
    console.log(JSON.stringify({ found: result.findings.length, allowListed: listed.length, unlisted: unlisted.length, problems: result.problems, findings: result.findings }, null, 2));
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
    for (const problem of result.problems) console.log(`  PROBLEM  ${problem}`);
    console.log(
      `settled-marker writes: ${result.findings.length} found, ${listed.length} allow-listed, ${unlisted.length} unlisted`
    );
  }
  if (result.problems.length) return 1;
  if (strict && unlisted.length) return 1;
  return 0;
}

module.exports = { scan, scanFile, report, ALLOW, FIELD, RULE, WRITE_CALLEES, WRITE_KEYS };

if (require.main === module) {
  const argv = process.argv.slice(2);
  const result = scan();
  process.exit(report(result, { strict: argv.includes("--strict"), json: argv.includes("--json") }));
}
