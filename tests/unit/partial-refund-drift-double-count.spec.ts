// The partial refund counted under a drifted provider id, pinned as a decision rather than a bug.
//
// `docs/partial-refund-drift-double-count.md` is the decision and its bound. These arms are what
// makes it checkable: the refusal that lets the second count happen, the full-total arm that still
// suppresses, and the id arm that suppresses a re-report which kept its provider id. Delete the
// refusal to "fix" the double count and the first arm reds, which is the point - the refusal is
// there because two genuinely distinct partials on one payment are indistinguishable from a
// re-report, and suppressing on that shape would drop real money off the books.
// The writer imports prisma; nothing here reaches a database, so the client is doubled to a proxy
// that answers null. The transaction double is the only thing the drive needs.
jest.mock("@packages/libs/prisma", () => ({
  __esModule: true,
  default: new Proxy({}, { get: () => new Proxy({}, { get: () => jest.fn(async () => null) }) }),
}));

import { countedMovementClaim, movementCandidatesByAmount } from "../../packages/utils/settled-refund-movement";
import { recordRefundedMinor } from "../../apps/order-service/src/utils/order-refund-record";

const PAYMENT = "pi_3PqExample";

// The row after one partial 2,000 landed on a 5,000 order, counted from a figure rather than from a
// provider refund object - which is what leaves it with no refund id, and what puts it in front of
// the amount arm at all: `movementCandidatesByAmount` only ever considers id-less movements.
type Movement = {
  refundId: string | null;
  amountMinor: number;
  landedMinor: number;
  paymentIntentId: string | null;
};

const fromAFigure: Movement = {
  refundId: null,
  amountMinor: 2000,
  landedMinor: 2000,
  paymentIntentId: PAYMENT,
};

const claim = (input: {
  movements: Movement[];
  refundId?: string | null;
  amountMinor: number;
  totalMinor: number;
  markerMinor?: number;
}) =>
  countedMovementClaim({
    movements: input.movements,
    refundId: input.refundId ?? null,
    amountMinor: input.amountMinor,
    totalMinor: input.totalMinor,
    markerMinor: input.markerMinor ?? 2000,
    paymentIntentId: PAYMENT,
  });

it("counts a partial re-reported under a drifted id, and says why it could not prove the match", () => {
  const answer = claim({
    movements: [fromAFigure],
    refundId: "re_second",
    amountMinor: 2000,
    totalMinor: 5000,
  });

  // The single same-payment candidate is there and the marker covers it - everything lines up
  // except the id, which drifted. The amount is below the total, so it can never be proven unique
  // on this order, and the count proceeds. This is the double count the decision accepts.
  expect(answer.arm).toBe("unproven");
  expect(answer).toMatchObject({ why: "amount_below_total" });
});

it("still suppresses a full-total refund that has to match by payment", () => {
  // The same shape at the order's whole total: the amount is unique on the order, so the single
  // same-payment candidate proves it and the money is not counted twice. This arm is what keeps
  // the refusal above narrow - it refuses partials, not payment matches.
  const answer = claim({
    movements: [{ ...fromAFigure, amountMinor: 5000, landedMinor: 5000 }],
    refundId: "re_second",
    amountMinor: 5000,
    totalMinor: 5000,
    markerMinor: 5000,
  });

  expect(answer.arm).toBe("one");
  expect(answer).toMatchObject({ matchedBy: "payment" });
});

it("suppresses a re-report that kept its provider id, partial or not", () => {
  // The id arm runs before the amount arm and does not care about the total: a report naming the
  // movement's own refund id is the same money whatever it is worth. This is the arm a stable
  // identity across the drift would use, and the reason the decision above is about identity
  // rather than about amounts.
  const answer = claim({
    movements: [{ ...fromAFigure, refundId: "re_first" }],
    refundId: "re_first",
    amountMinor: 2000,
    totalMinor: 5000,
  });

  expect(answer.arm).toBe("one");
  expect(answer).toMatchObject({ matchedBy: "id" });
});

it("counts a report with no id at all, which never reaches the claim", () => {
  // Pinned because the first version of this row said the double count was "a refund with no id".
  // It is not: the id-less report is never asked the question - `recordRefundedMinor` only calls
  // the claim inside its `if (input.refundId)` block - so the double count is a drift, not an
  // absence. The arm here is what that report would answer if it were asked, and it is not asked.
  const answer = claim({ movements: [fromAFigure], refundId: null, amountMinor: 2000, totalMinor: 5000 });

  expect(answer.arm).toBe("unproven");
  expect(answer).toMatchObject({ why: "amount_below_total" });
});

// Two readings the note used to state rather than drive. Both are driven here because a note that
// describes what the code does has to have run the code, and the reviewer named both of these as
// readings on the first version.
describe("the note's two readings, driven", () => {
  it("only ever considers movements with no refund id when matching by amount", () => {
    // A movement that carries the provider's id is matchable by identity, so it is not an amount
    // candidate: if it were, a row with a named movement would also be matched by any later report
    // of the same amount, which is the direction that drops real money.
    const candidates = movementCandidatesByAmount({
      movements: [
        { refundId: "re_named", amountMinor: 2000, landedMinor: 2000, paymentIntentId: PAYMENT },
        { refundId: null, amountMinor: 2000, landedMinor: 2000, paymentIntentId: PAYMENT },
      ],
      amountMinor: 2000,
      // The claim's question, named: this arm asks whether the figure that MOVED is already
      // counted. Without the field the call does not compile, which is the point of naming it.
      match: "moved",
    });

    expect(candidates).toHaveLength(1);
    expect(candidates[0]).toEqual({ amountMinor: 2000, landedMinor: 2000, paymentIntentId: PAYMENT });
  });

  it("adds only what the total has room for, and reports the rest as past the order", async () => {
    // This case used to pin the opposite contract, and its own name said so: "adds the full amount
    // past the order total, because nothing caps the money-moved arm". The cap removes that arm's
    // freedom - `refundedMinor` means money returned against this order's value, and a figure past
    // the total is not that - so the case is re-asserted rather than deleted: an order of 5,000
    // already carrying 4,000 takes a second 2,000 report as 1,000 on the column, and the other
    // 1,000 is still reported as money that went past the total.
    let written: any = null;
    const tx = {
      orders: {
        findUnique: async () => ({
          refundedMinor: 4000,
          refundStatus: "manual",
          refundSettledMinor: 4000,
          refundOwedMinor: null,
          refundSettledBaseMinor: null,
          refundSettledIds: ["re_first"],
          refundFailedIds: [],
          refundSettledMovements: [
            { refundId: "re_first", amountMinor: 2000, landedMinor: 2000, paymentIntentId: PAYMENT },
            { refundId: "re_second", amountMinor: 2000, landedMinor: 4000, paymentIntentId: PAYMENT },
          ],
        }),
        updateMany: async (args: any) => {
          written = args;
          return { count: 1 };
        },
      },
    };

    const outcome = await recordRefundedMinor({
      tx: tx as any,
      orderId: "o1",
      amountMinor: 2000,
      orderTotalMinor: 5000,
      moneyMoved: true,
      // A third id, so the id arm matches nothing and the amount arm refuses below the total.
      refundId: "re_third",
      paymentIntentId: PAYMENT,
    });

    // The fact this case guards, restated: the money-moved arm may no longer write the column past
    // the order's total, and the overshoot survives as a report rather than as a figure on the
    // column. `overTotal` is the flag the caller turns into a warning and a case event, and
    // `pastTotalMinor` is the magnitude those name - 2,000 called for, 1,000 of it past the total.
    // Rewriting this case to match the new numbers without saying which fact it holds would have
    // left it passing over a column that no longer means what it did.
    expect(outcome).toMatchObject({
      ok: true,
      refundedTotal: 5000,
      overTotal: true,
      committedRawMinor: 2000,
      pastTotalMinor: 1000,
    });
    expect(written.data.refundedMinor).toEqual({ increment: 1000 });
  });
});
