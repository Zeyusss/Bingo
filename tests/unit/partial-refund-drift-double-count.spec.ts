// The partial refund counted under a drifted provider id, pinned as a decision rather than a bug.
//
// `docs/partial-refund-drift-double-count.md` is the decision and its bound. These arms are what
// makes it checkable: the refusal that lets the second count happen, the full-total arm that still
// suppresses, and the id arm that suppresses a re-report which kept its provider id. Delete the
// refusal to "fix" the double count and the first arm reds, which is the point - the refusal is
// there because two genuinely distinct partials on one payment are indistinguishable from a
// re-report, and suppressing on that shape would drop real money off the books.
import { countedMovementClaim } from "../../packages/utils/settled-refund-movement";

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
