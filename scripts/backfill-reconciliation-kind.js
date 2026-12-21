#!/usr/bin/env node
// One-time backfill: every stamped order gets the reconciliation kind its sentence means.
//
// Row 1189. A stamp on an order is one of four facts about money - a payment whose stock
// was released, a claim whose completion did not go through, a chargeback, or a completion
// a case refused - and until this row the only thing that said which one was the sentence
// written beside it. Every reader compared that sentence, trimmed and exact, so editing a
// sentence moved rows between families without a single writer changing: the capture guard
// stopped asking the provider for a capture state, the lost-chargeback close matched nothing
// and left the operator's figure unwritten, a won dispute cleared nothing.
//
// The writers now write reconciliationKind in the same update as the sentence, and the
// readers read the kind. Rows stamped before that carry no kind, and the readers fall back
// to the sentence for them, so nothing breaks while this has not run - which is also why
// the queue does not improve until it has.
//
// What it writes: reconciliationKind, from the sentences below. Nothing else. It never
// edits a sentence, and it never writes on a row that already carries a kind, so a second
// run writes nothing.
//
// The sentences are copied here because this runs on plain node and the constants live
// in a TypeScript package. tests/unit/backfill-reconciliation-kind.spec.ts compares this map
// to RECONCILIATION_REASON_BY_KIND, so the copy cannot drift from the module without the
// unit suite going red.
//
// Classification, in this order and nothing else:
//   1. the sentence is one of the known ones          -> that kind
//   2. the sentence is unrecognised and the order has
//      a completion_refused case event                 -> completion_refused, reported as
//                                                         recovered from case_events
//   3. the sentence is unrecognised and there is no
//      such event                                      -> nothing written, reported
//   4. the sentence says one kind and a
//      completion_refused case event also exists       -> nothing written, reported as a
//                                                         conflict
//
// Rule 2 exists because of the ordering: if a sentence is edited before this runs, the
// completion-refused family is the only one that can be recovered, because it is the only
// one that leaves an event behind. The other three leave nothing but the sentence.
//
// Rule 4 reports rather than resolves. It should be impossible - the stamp is a
// compare-and-set that only matches an order with no stamp, so a completion refusal cannot
// replace another writer's sentence - and a case that cannot happen is exactly the kind of
// thing that is worth seeing rather than deciding on the spot.
//
// The quiet direction is impossible by construction, and that is the point of the row: the
// only path to completion_refused requires either the sentence itself or a completion_refused
// case event, so a completion-refused row cannot come out of this as stranded_payment,
// lost_claim or dispute. That is the failure that would silently skip the capture guard the
// clear route now runs before it completes.
//
// Usage:
//   node scripts/backfill-reconciliation-kind.js            # report only (the default)
//   node scripts/backfill-reconciliation-kind.js --apply    # write
//
// --dry-run is accepted as an alias for the default. The dry pass is a gate, not a
// formality: its output goes to the money reviewer before any write runs, because a wrong
// kind here is not a label, it is the queue choosing a different action on a row.

// Kept in step with packages/utils/reconciliation-reason.ts, and pinned there by the spec.
const SENTENCE_BY_KIND = {
  stranded_payment:
    "Payment captured for an order whose stock is no longer held. The order was not completed and nothing automatic will touch it.",
  lost_claim:
    "Payment captured for an order whose completion did not go through. Nothing was completed and nothing was refunded; a person decides whether to complete it or refund the buyer.",
  dispute:
    "A chargeback was opened on this payment. This order is held, and nothing moves on it, until the bank's decision is recorded.",
  completion_refused:
    "A case decided no refund was owed, nothing was completed and nothing refunded, and a person decides what happens to it.",
  // Row 1193's two, so a row the expiry sweep stamped before that row's writers recorded
  // kinds is classified rather than reported as unclassifiable.
  payment_unconfirmed_at_expiry:
    "The checkout window ended while the provider still reported this order's payment as open. The order was not closed and nothing automatic will touch it; a person confirms what the payment did.",
  provider_unreachable_at_expiry:
    "The checkout window ended and the provider could not be asked what this order's payment did. The order was not closed; a person checks the payment and decides.",
  cancelled_after_payment:
    "A payment was captured for this order after it was cancelled. Nothing was completed and nothing was refunded; a person decides whether to refund the buyer.",
};

const KIND_BY_SENTENCE = new Map(
  Object.entries(SENTENCE_BY_KIND).map(([kind, sentence]) => [sentence, kind]),
);

const COMPLETION_REFUSED = "completion_refused";
const CHUNK = 200;

/**
 * Which kind a stamped row is, from its sentence and whether a completion refusal left an
 * event on one of its cases.
 *
 * Pure, and deliberately narrow: a known sentence or a completion_refused event, never a
 * prefix, a substring or a similarity. A sentence this does not recognise is reported, not
 * matched to its nearest neighbour - the two directions of a wrong guess cost different
 * things, and one of them is a seller not being paid.
 */
const classify = ({ sentence, completionRefusedEvent } = {}) => {
  const trimmed = (sentence ?? "").trim();
  const fromSentence = trimmed ? KIND_BY_SENTENCE.get(trimmed) : undefined;

  if (fromSentence && fromSentence !== COMPLETION_REFUSED && completionRefusedEvent) {
    // The sentence says one family and the case events say another. Nothing is written:
    // choosing here would be choosing which record to disbelieve.
    return { kind: null, bucket: "conflict", sentenceKind: fromSentence };
  }
  if (fromSentence) return { kind: fromSentence, bucket: "known_sentence" };
  if (completionRefusedEvent) return { kind: COMPLETION_REFUSED, bucket: "recovered" };
  return { kind: null, bucket: "unclassifiable" };
};

const chunks = (list, size) => {
  const out = [];
  for (let i = 0; i < list.length; i += size) out.push(list.slice(i, i + size));
  return out;
};

// The write is guarded on the row still having no kind and still carrying the sentence this
// run read. Without the second guard a sentence edited between the read and the write would
// get a kind that disagrees with it, which is the one state the readers cannot recover from:
// the kind wins, and it would win wrongly.
const writeWhere = (row) => ({
  id: row.id,
  AND: [
    { OR: [{ reconciliationKind: null }, { reconciliationKind: { isSet: false } }] },
    row.reconciliationReason === null || row.reconciliationReason === undefined
      ? { OR: [{ reconciliationReason: null }, { reconciliationReason: { isSet: false } }] }
      : { reconciliationReason: row.reconciliationReason },
  ],
});

const run = async ({ prisma, apply = false, log = console.log } = {}) => {
  const rows = await prisma.orders.findMany({
    where: {
      // A stamp, or a sentence left on a row whose stamp was cleared: both are read, because
      // the sentence is what a reader falls back to and a kind on it is the same fact.
      OR: [{ needsReconciliationAt: { not: null } }, { reconciliationReason: { not: null } }],
    },
    select: {
      id: true,
      needsReconciliationAt: true,
      reconciliationReason: true,
      reconciliationKind: true,
    },
  });

  const ids = rows.map((row) => row.id);

  // A completion refusal is recorded on the case, not on the order, so the event is reached
  // through the order's cases. Only the completion-refused family leaves one behind.
  const ordersWithRefusal = new Set();
  for (const batch of chunks(ids, CHUNK)) {
    if (batch.length === 0) continue;
    const cases = await prisma.order_cases.findMany({
      where: { orderId: { in: batch } },
      select: { id: true, orderId: true },
    });
    if (cases.length === 0) continue;
    const events = await prisma.case_events.findMany({
      where: { caseId: { in: cases.map((row) => row.id) }, kind: COMPLETION_REFUSED },
      select: { caseId: true },
    });
    const refusedCaseIds = new Set(events.map((event) => event.caseId));
    for (const row of cases) {
      if (refusedCaseIds.has(row.id)) ordersWithRefusal.add(row.orderId);
    }
  }

  const stamped = rows.filter((row) => row.needsReconciliationAt).length;
  const withKind = rows.filter((row) => (row.reconciliationKind ?? "").trim());
  const decided = [];
  const recovered = [];
  const unclassifiable = [];
  const conflict = [];

  for (const row of rows) {
    // A row that already carries a kind is not this script's business, whatever its sentence
    // says now: a second run writes nothing, and a hand-fixed row is not overwritten.
    if ((row.reconciliationKind ?? "").trim()) continue;
    const decision = classify({
      sentence: row.reconciliationReason,
      completionRefusedEvent: ordersWithRefusal.has(row.id),
    });
    if (decision.bucket === "conflict") conflict.push({ row, decision });
    else if (decision.bucket === "unclassifiable") unclassifiable.push({ row, decision });
    else if (decision.bucket === "recovered") recovered.push({ row, decision });
    else decided.push({ row, decision });
  }

  const byKind = Object.fromEntries(Object.keys(SENTENCE_BY_KIND).map((kind) => [kind, 0]));
  for (const { decision } of decided) byKind[decision.kind] += 1;

  log(
    `reconciliation kind backfill: ${apply ? "apply" : "report only (pass --apply to write)"}`,
  );
  log(`rows with a stamp or a sentence: ${rows.length} (stamped: ${stamped})`);
  log(`already carrying a kind, left alone: ${withKind.length}`);
  log(`decided from a known sentence: ${decided.length}`);
  for (const [kind, count] of Object.entries(byKind)) log(`  ${kind}: ${count}`);
  log(`recovered from case_events: ${recovered.length}`);
  for (const { row } of recovered) log(`  - ${row.id} (no known sentence, has a completion_refused case event)`);
  log(`unclassifiable, left alone: ${unclassifiable.length}`);
  for (const { row } of unclassifiable) {
    const sentence = (row.reconciliationReason ?? "").trim();
    log(`  - ${row.id} (sentence: ${sentence ? JSON.stringify(sentence) : "none"})`);
  }
  log(`conflict, left alone: ${conflict.length}`);
  for (const { row, decision } of conflict) {
    log(
      `  - ${row.id} (sentence says ${decision.sentenceKind}, and a completion_refused case event exists)`,
    );
  }

  const toWrite = [...decided, ...recovered];
  if (!apply) {
    log(`would write ${toWrite.length}`);
    return { rows: rows.length, written: 0, wouldWrite: toWrite.length, byKind };
  }

  let written = 0;
  for (const { row, decision } of toWrite) {
    const result = await prisma.orders.updateMany({
      where: writeWhere(row),
      data: { reconciliationKind: decision.kind },
    });
    written += result.count;
  }
  log(`wrote ${written}`);
  if (written !== toWrite.length) {
    // Not an error: the row was given a kind or its sentence changed while this ran, and
    // both guards leave it alone on purpose. It is worth saying out loud, because the
    // report above and the store now disagree.
    log(
      `  ${toWrite.length - written} row(s) were not written: they gained a kind or their sentence changed while this ran`,
    );
  }
  return { rows: rows.length, written, wouldWrite: toWrite.length, byKind };
};

const main = async () => {
  const apply = process.argv.includes("--apply");
  const { PrismaClient } = require("@prisma/client");
  const prisma = new PrismaClient();
  try {
    await run({ prisma, apply });
  } finally {
    await prisma.$disconnect();
  }
};

if (require.main === module) {
  main().catch((error) => {
    console.error(error);
    process.exit(1);
  });
}

module.exports = { classify, run, writeWhere, SENTENCE_BY_KIND };
