// A provider refund on a close records the fact without overwriting a case's figure.
//
// The close arms used to write settledRefundRecord/refundRecord under `where: { id, status }`
// alone, so an order a case had priced (refundStatus "manual_pending") or a person was settling
// had its refund fields overwritten by the webhook, and the case's own settle route then matched
// nothing. The provider has already sent the money back - that is what puts the handler there -
// so the close cannot refuse the fact. It declines the row and records the fact on the log.
//
// Row 3469 is the second half of that: the replaced-session claim and its reclaim were given the
// refusal in #2313, and the seller-unavailable close and the completion-refused close kept a
// claim that matched on id and status alone, so the same overwrite was still reachable there.
import fs from "fs";
import path from "path";

jest.mock("stripe", () => class StripeMock {}, { virtual: true });
jest.mock("node-cron", () => ({
  __esModule: true,
  default: { schedule: jest.fn(() => ({ stop: jest.fn(), start: jest.fn() })) },
}));
jest.mock("@packages/libs/prisma", () => ({
  __esModule: true,
  default: { $transaction: jest.fn(), orders: { updateMany: jest.fn(), findUnique: jest.fn() } },
}));
// The order detail's reader lives in `orders.ts`, which pulls the mailer in; the module is not
// installed in this sandbox and nothing here sends mail.
jest.mock("@packages/mail", () => ({ sendEmail: jest.fn().mockResolvedValue(true) }));
jest.mock("@packages/libs/redis", () => ({
  __esModule: true,
  default: { get: jest.fn(), set: jest.fn(), del: jest.fn() },
}));
jest.mock("../../apps/order-service/src/utils/order-events", () => ({
  ...jest.requireActual("../../apps/order-service/src/utils/order-events"),
  recordOrderEventOnly: jest.fn(async () => ({ count: 1, seq: 1 })),
}));

import prisma from "@packages/libs/prisma";
import { EMPTY_ORDER_STATE, applyOrderEvent } from "@packages/utils/order-state";
import { recordOrderEventOnly } from "../../apps/order-service/src/utils/order-events";
import {
  providerCloseNeedsNoRefundRecord,
  orderCarriesARefundRecord,
  noteProviderRefundOwnedElsewhere,
  providerRefundOwnedElsewhereNote,
  closeReleasesStock,
  rowTheClaimMet,
} from "../../apps/order-service/src/utils/provider-refund-owned-elsewhere";
import {
  noRefundFigureClause,
  recordRefundObligation,
  REFUND_RECORD_FIGURES,
  type RefundWriterIdentity,
} from "../../apps/order-service/src/utils/order-refund-record";

// A fixture cannot call the mint - `recordRefundObligation` writes rows - so this stands in for it.
// It is the only cast in the file, and the case below it is what keeps the brand from being a
// convention: with the brand dropped from the claim's parameter, that case's directive is unused and
// `typecheck-changed-specs` reds.
const identityOf = (value: string) => value as RefundWriterIdentity;

const db = prisma as any;
const append = recordOrderEventOnly as unknown as jest.Mock;

beforeEach(() => {
  jest.clearAllMocks();
  db.$transaction = jest.fn(async (fn: any) => fn({}));
});

describe("the provider-side close yields a refund a case or a person owns", () => {
  // Every status the collection can hold, plus one nobody has written yet. The old guard was a
  // `notIn` over a free String, so it claimed `manual`, `manual_settled`, `pending` and any value
  // invented later - the states it exists to protect. This asserts the row per status rather than
  // the clause's shape, so a status added tomorrow is covered without an edit here.
  const RECORDED = [
    "manual_pending",
    "manual_settled",
    "manual",
    "pending",
    "refunded",
    "disputed",
    "unverified",
    "failed",
    "case_owned_later",
  ];

  it.each(RECORDED)("does not claim a row that records %s", (status) => {
    const row = { id: "order-1", status: "abandoned", refundStatus: status };
    expect(claimMatches(row)).toBe(false);
    // And the close knows why it did not claim it, so the fact is recorded on the log instead.
    expect(orderCarriesARefundRecord(row)).toBe(true);
  });

  // The obligation that runs before the send mints an identity and marks the row pending with it;
  // the close that runs after the send claims the row by that value. This is the shape that decides
  // whether the guard refuses its own writer as well as a case's.
  it("closes the row its own obligation marked pending, and refuses the same row marked by another run", () => {
    const mine = "run-that-is-closing";
    const earlier = "run-from-an-earlier-attempt";
    const markedBy = (writer?: string) => ({
      id: "order-1",
      status: "abandoned",
      refundStatus: "pending",
      ...(writer ? { refundWriterId: writer } : {}),
    });

    // Its own pending record: claimed. Without this the session refunds and never closes, which is
    // the defect the four doors were refusing into.
    expect(claimAccepts(markedBy(mine), identityOf(mine))).toBe(true);
    // Another run's pending record: refused. Accepting "pending" on its own would pass the case
    // above and reopen row 3806 - a previous attempt's record is indistinguishable by status.
    expect(claimAccepts(markedBy(earlier), identityOf(mine))).toBe(false);
    // A pending record written before the obligation recorded an identity: refused the same way.
    expect(claimAccepts(markedBy(), identityOf(mine))).toBe(false);
    // And a close that was given no identity claims no pending record at all.
    expect(claimAccepts(markedBy(mine))).toBe(false);
  });

  // The brand, held by the type checker rather than by this file's reading of the signature. If the
  // claim's parameter goes back to `string`, the directive below becomes unused and
  // `typecheck-changed-specs` reds - which is the difference between a rule and a comment, and the
  // whole point of row 3813.
  it("refuses a plain string where an identity is required", () => {
    // @ts-expect-error a string read from a row, an event or another argument is not an identity
    const clause = providerCloseNeedsNoRefundRecord("refundWriterId-read-from-a-row");
    // At runtime the string still builds a clause: the type is what refuses it, so the case is the
    // directive above and this line only shows what the value would have done.
    // Two arms now: "carries no record at all" and "carries this run's own pending obligation".
    // The count is the shape's, so a third arm added here has to be a deliberate edit.
    expect((clause.OR as any[]).length).toBe(2);
  });

  it("claims a row that carries no refund record, in both shapes the collection holds", () => {
    // Checkout writes the column as null; the rows older than that write carry it absent.
    expect(claimMatches({ id: "order-1", status: "abandoned", refundStatus: null })).toBe(true);
    expect(claimMatches({ id: "order-1", status: "abandoned" })).toBe(true);
    expect(orderCarriesARefundRecord({ id: "order-1", status: "abandoned" })).toBe(false);
    expect(orderCarriesARefundRecord({ id: "order-1", refundStatus: "   " })).toBe(false);
  });

  it("builds the claim from the shared absent-column filter", () => {
    // `unset` is the tree's one filter for an optional column: Prisma does not match
    // `{ refundStatus: null }` against a field that was never written, so a bare null test would
    // match no checkout row and the close would silently stop claiming anything.
    // Called without an identity on purpose: this is the runtime guard, which no TypeScript call
    // site can reach any more because the argument is required. The cast is the point of the case -
    // a value that arrives without one gets the plain no-record clause rather than a claim that
    // accepts a row it cannot vouch for.
    expect(providerCloseNeedsNoRefundRecord(undefined as unknown as RefundWriterIdentity)).toEqual({
      AND: [
        { OR: [{ refundStatus: null }, { refundStatus: { isSet: false } }] },
        // The positive test in three arms, not the negation of `gt: 0`: that negation matches
        // nothing on a column that was never written, which is every clean order.
        {
          AND: REFUND_RECORD_FIGURES.map((field) => ({
            OR: [{ [field]: null }, { [field]: { isSet: false } }, { [field]: { lte: 0 } }],
          })),
        },
      ],
    });
  });

  it("records the provider's amount and refund id on the log instead of the row", async () => {
    await noteProviderRefundOwnedElsewhere({
      order: { id: "order-1", total: 250, status: "abandoned", refundStatus: "manual_pending" },
      refunded: true,
      refundId: "re_123",
      eventId: "evt_1",
      arm: "replaced-session-reclaim",
    });

    expect(db.orders.updateMany).not.toHaveBeenCalled();
    expect(append).toHaveBeenCalledTimes(1);
    const event = append.mock.calls[0][1];
    expect(event.kind).toBe("refund_record_refused");
    expect(event.actorType).toBe("provider");
    expect(event.data.amountMinor).toBe(25000);
    expect(event.data.refundId).toBe("re_123");
    expect(event.data.note).toContain("manual_pending");
    expect(event.data.note).toContain("250.00");
    expect(event.discriminator).toContain("evt_1");
    // The payload the order's refusal block reads (`refundRecordRefusalsOf`, `orders.ts:9440`): the
    // four fields, in the vocabulary the sentence is composed from. Before this the note was a
    // settlement, so it never reached that block and its own sentence was never rendered anywhere.
    expect(event.data.refundOutcome).toBe("refunded");
    expect(event.data.reason).toBe("settled_elsewhere");
    expect(event.data.refusedStatus).toBe("manual_pending");
  });

  it("puts no money in the fold, because this order did not record the refund", async () => {
    // The defect this kind change closes, driven from the event rather than from a comment: the
    // note carried `refund_settled`, and the fold sums that kind into `refundedMinor`. A row whose
    // column said 120.00 read as 300.00 in the log on the verifier's scratch row. A refusal is a
    // fact about the record, so the fold must answer the same before and after it.
    await noteProviderRefundOwnedElsewhere({
      order: { id: "order-3", total: 250, status: "abandoned", refundStatus: "manual_pending" },
      refunded: true,
      refundId: "re_789",
      eventId: "evt_3",
      arm: "seller-unavailable",
    });
    const event = append.mock.calls[0][1];
    // A state with money already in it, not the empty one: from `EMPTY_ORDER_STATE` a reset and a
    // no-op are the same answer, so the case would pass on an arm that zeroed everything. These are
    // the figures the verifier's scratch row carried - 120.00 back, 300.00 committed - and the arm
    // has to leave all three where they are.
    const before = {
      ...EMPTY_ORDER_STATE,
      refundedMinor: 12_000,
      committedMinor: 30_000,
      moneyState: "partly_refunded" as const,
    };
    const folded = applyOrderEvent(before, {
      kind: event.kind,
      at: new Date("2026-12-25T00:00:00Z"),
      data: event.data,
    } as any);
    expect(folded.refundedMinor).toBe(12_000);
    expect(folded.committedMinor).toBe(30_000);
    expect(folded.moneyState).toBe("partly_refunded");
  });

  it("says a refund that has not settled is committed, not settled", async () => {
    await noteProviderRefundOwnedElsewhere({
      order: { id: "order-2", total: 100, status: "abandoned", refundStatus: "disputed" },
      refunded: false,
      refundId: "re_456",
      eventId: "evt_2",
      arm: "replaced-session",
    });
    expect(append.mock.calls[0][1].kind).toBe("refund_committed");
  });

  it("carries the guard on every close arm, in both files that close an order", () => {
    const read = (relative: string) => fs.readFileSync(path.join(process.cwd(), relative), "utf8");
    const orders = read("apps/order-service/src/controllers/order/orders.ts");
    const shared = read("apps/order-service/src/controllers/order/shared.ts");
    // The claim takes the identity the obligation minted for this run, so every arm has to pass
    // one: a call with no argument falls back to refusing every record, including its own.
    // The guard takes the identity and, where the caller has it, the row this run read - the second
    // argument is what pins the own-obligation arm to the figures the read took.
    const guarded = /AND: \[[^\]]*providerCloseNeedsNoRefundRecord\(\w+\.identity, order\)[^\]]*\]/g;
    // The replaced-session claim, its reclaim, and the seller-unavailable close.
    expect(orders.match(guarded)?.length).toBe(3);
    // The completion-refused close.
    expect(shared.match(guarded)?.length).toBe(1);
    // All four arms note the refund they declined to write, and name themselves. The two
    // replaced-session arms did from the start; the two session-ending closes could not while the
    // claim refused on `refundStatus` alone, because each refuses a case-owned row earlier, before
    // the provider is asked. They can now: those earlier reads use `hasRefundOnRecord`, which does
    // not see `refundSettledMinor`, so a marker-only row reaches their claim, is refused there, and
    // is noted here rather than closed in silence.
    expect((orders.match(/noteProviderRefundOwnedElsewhere\(\{/g) ?? []).length).toBe(3);
    expect((shared.match(/noteProviderRefundOwnedElsewhere\(\{/g) ?? []).length).toBe(1);
    expect(orders).toContain('arm: "seller-unavailable"');
    expect(shared).toContain('arm: "completion-refused"');
  });


  // The status-only claim let this shape through, and the write that followed replaced the figure
  // with the order's whole total: a row that said "this much came back" then said "all of it did".
  it.each(REFUND_RECORD_FIGURES)("refuses a row whose only refund fact is %s", (field) => {
    const row = { id: "order-1", status: "abandoned", [field]: 500 };
    expect(claimMatches(row)).toBe(false);
    // And the close knows why, so the fact is recorded on the log instead of being dropped.
    expect(orderCarriesARefundRecord(row)).toBe(true);
  });

  it("still claims a row whose figures are zero or absent, which is no record at all", () => {
    expect(claimMatches({ id: "order-1", status: "abandoned", refundedMinor: 0, refundOwedMinor: 0 })).toBe(true);
    expect(orderCarriesARefundRecord({ id: "order-1", refundedMinor: 0, refundOwedMinor: 0 })).toBe(false);
    // A negative figure is not a refund either; the clause tests above zero rather than "set".
    expect(claimMatches({ id: "order-1", status: "abandoned", refundedMinor: -1 })).toBe(true);
  });

  // The obligation is the write that runs before the send, and its data is
  // `refundRecord(false, total)` - which sets `refundedMinor` to the order's whole total. Unguarded
  // on the figures it replaced a part figure or a committed figure with "the whole order went back",
  // and the close that followed accepted its own obligation by identity, so nothing downstream
  // caught it.
  it("treats a figure as standing only above zero, in all three shapes a column holds", () => {
    expect(matchesClause(noRefundFigureClause(), { refundedMinor: 500 })).toBe(false);
    expect(matchesClause(noRefundFigureClause(), { refundSettledMinor: 500 })).toBe(false);
    expect(matchesClause(noRefundFigureClause(), { refundOwedMinor: 500 })).toBe(false);
    // The three shapes a column carrying no figure holds, which is the half the negation of
    // `gt: 0` got wrong: never written, written null, written zero.
    expect(matchesClause(noRefundFigureClause(), {})).toBe(true);
    expect(matchesClause(noRefundFigureClause(), { refundedMinor: null })).toBe(true);
    expect(matchesClause(noRefundFigureClause(), { refundedMinor: 0 })).toBe(true);
  });

  // A refused row is not this run's to close, so its units stay with whatever closes it - the cron's
  // abandon path, or a case's cancel. Releasing here would either land twice against that path or
  // leave a pending row holding no stock. Stated once, in one function, so the three closes agree.
  it("releases stock only for the row this run claimed", () => {
    // The rule is about the row: all three sites reach this after `if (count !== 1) continue`, so a
    // count parameter here was a second, dead test of a fact the caller had already settled.
    expect(closeReleasesStock({ status: "pending_payment" })).toBe(true);
    expect(closeReleasesStock({ status: "abandoned" })).toBe(false);
    expect(closeReleasesStock(null)).toBe(false);
  });

  it.each([
    ["seller-unavailable", "shop_blocked", "whose seller is unavailable"],
    ["completion-refused", "completion_refused", "whose commit was refused"],
  ] as const)("names %s in the note it leaves", (arm, cause, phrase) => {
    const event = providerRefundOwnedElsewhereNote({
      orderId: "order-1",
      refunded: true,
      amountMinor: 25000,
      refundId: "re_789",
      eventId: "evt_9",
      arm,
      from: "pending_payment",
      refundStatusAsRead: null,
    });
    const data = event.data as any;
    expect(data.cause).toBe(cause);
    expect(data.note).toContain(phrase);
    expect(event.discriminator).toContain(arm);
    expect(event.discriminator).toContain("evt_9");
  });

  // The obligation is the write that runs before the send. It keeps claiming a row that already
  // carries a figure - the window it exists to close is the cancel door's, and that reads the
  // status - but it no longer prices that row: `refundRecord(false, total)` assigns `refundedMinor`
  // the order's whole total, and on a row carrying a part figure or a committed figure that
  // restated a partial refund as a complete one. Measured on a scratch row before this cut: it
  // ended with `refundedMinor: 50000` beside `refundOwedMinor: 50000`.
  it("claims a row that carries a figure, and writes the status without pricing it", async () => {
    db.orders.updateMany = jest.fn(async () => ({ count: 1 }));
    const { claimed } = await recordRefundObligation(db, [
      { id: "order-1", status: "Cancelled", total: 500, refundOwedMinor: 50000 },
    ]);
    const call = (db.orders.updateMany as jest.Mock).mock.calls[0][0];
    expect(claimed).toEqual(["order-1"]);
    // The status and the identity, because the cancel door reads the status.
    expect(call.data.refundStatus).toBe("pending");
    expect(typeof call.data.refundWriterId).toBe("string");
    // And no figure: the row's own 500.00 owed stays exactly as it was.
    expect(call.data.refundedMinor).toBeUndefined();
  });

  it("still prices a row that carries no figure, which is what the sweep pays from", async () => {
    db.orders.updateMany = jest.fn(async () => ({ count: 1 }));
    await recordRefundObligation(db, [{ id: "order-2", status: "pending_payment", total: 100 }]);
    const call = (db.orders.updateMany as jest.Mock).mock.calls[0][0];
    expect(call.data.refundedMinor).toBe(10_000);
  });

  // And the close cannot claim that row back by identity: the obligation marks it pending, so the
  // own-obligation arm is the one that would accept it, and that arm now requires no figure.
  it("claims its own obligation only on a row whose read found no figure", () => {
    const mine = "run-that-is-closing";
    const cleanRead = { id: "order-2", status: "pending_payment" };
    // The obligation priced this row, so it now carries `refundedMinor` as the order total - and the
    // close still claims it, which is what closes the order.
    expect(
      claimAccepts(
        { ...cleanRead, refundedMinor: 10_000, refundStatus: "pending", refundWriterId: mine },
        identityOf(mine),
        cleanRead,
      ),
    ).toBe(true);
    // The read found 500.00 owed, so the obligation wrote the status and the identity alone and the
    // close refuses its own record rather than pricing the row.
    const owedRead = { id: "order-1", status: "Cancelled", refundOwedMinor: 50000 };
    expect(
      claimAccepts({ ...owedRead, refundStatus: "pending", refundWriterId: mine }, identityOf(mine), owedRead),
    ).toBe(false);
  });

  // The note is built from the row the claim met, not from the copy the handler read, so the
  // re-read has to carry the figures the detector reads. Without them the detector answers "carries
  // nothing" for exactly the row this cut refuses, and the note never fires - a clause that is right
  // and never consulted.
  it("re-reads the figures the detector reads when the claim matched nothing", async () => {
    db.orders.findUnique = jest.fn(async () => ({ id: "order-1", status: "abandoned", refundOwedMinor: 500 }));
    await rowTheClaimMet({ id: "order-1", status: "abandoned" });
    const select = (db.orders.findUnique as jest.Mock).mock.calls[0][0].select;
    expect(Object.keys(select)).toEqual(
      expect.arrayContaining(["refundStatus", "refundedMinor", "refundSettledMinor", "refundOwedMinor"]),
    );
    // A copy already carrying a figure answers without a read at all.
    db.orders.findUnique = jest.fn();
    const inHand = await rowTheClaimMet({ id: "order-2", refundedMinor: 100 });
    expect(inHand).toEqual({ id: "order-2", refundedMinor: 100 });
    expect(db.orders.findUnique).not.toHaveBeenCalled();
  });
});

// The claim's clause read as a predicate over a row. An evaluator rather than a hand-copy of the
// shape: the clause is an AND of the absent-status filter and the figure filter, and a matcher that
// knew only the old OR would answer "no" to everything the moment the shape grew - a passing case
// that pins nothing.
function matchesClause(clause: any, row: Record<string, any>): boolean {
  if (!clause || typeof clause !== "object") return true;
  return Object.entries(clause).every(([key, value]) => {
    if (key === "AND") return (value as any[]).every((arm) => matchesClause(arm, row));
    if (key === "OR") return (value as any[]).some((arm) => matchesClause(arm, row));
    if (key === "NOT") return !matchesClause(value, row);
    const present = key in row && row[key] !== undefined && row[key] !== null;
    if (value === null) return !present;
    if (value && typeof value === "object") {
      const spec = value as any;
      if ("isSet" in spec) return spec.isSet === false ? !present : present;
      if ("gt" in spec) return present && Number(row[key]) > spec.gt;
      if ("lte" in spec) return !present || Number(row[key]) <= spec.lte;
      if ("notIn" in spec) return present && !spec.notIn.includes(row[key]);
      if ("not" in spec) return row[key] !== spec.not;
      return false;
    }
    return row[key] === value;
  });
}

const ANY_IDENTITY = "identity-for-a-claim-shape" as unknown as RefundWriterIdentity;

function claimMatches(row: Record<string, any>): boolean {
  return matchesClause(providerCloseNeedsNoRefundRecord(ANY_IDENTITY), row);
}

function claimAccepts(
  row: Record<string, any>,
  writtenBy: RefundWriterIdentity = ANY_IDENTITY,
  figuresAsRead?: Record<string, any> | null,
): boolean {
  return matchesClause(providerCloseNeedsNoRefundRecord(writtenBy, figuresAsRead), row);
}
