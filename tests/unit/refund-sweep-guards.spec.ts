// The three guards that take a row out of the refund sweep, named in one place.
//
// reconcileRefundsJob asks the provider about an unverified refund every half hour, and
// three clauses skip a row entirely. A row that picks up a dispute stamp, a case hold or a
// chargeback loss stops being asked while it stays unverified, and the buyer's page used to
// keep telling them "we will try again".
//
// The page cannot derive this: the three guards are columns, and the fold reads
// order_events only - nothing under apps/ writes chargeback_opened, chargeback_won or
// chargeback_lost, so the fold's disputed arm is unreachable from the log. So the facts are
// named once in @packages/utils/refund-sweep, the sweep's clauses are pinned to those names
// here, and the page is handed the answer.
jest.mock("@packages/libs/prisma", () => {
  const prisma: any = {};
  return { __esModule: true, default: prisma, prisma, PrismaClient: class {} };
});

import { readFileSync } from "fs";
import { join } from "path";
import {
  REFUND_SWEEP_STOPS,
  refundSweepStopNamed,
  refundSweepStoppedBy,
  refundSweepWillNotAsk,
} from "@packages/utils/refund-sweep";
import { noCaseHoldsTheMoney } from "../../apps/order-service/src/utils/case-rules";
import { chargebackLossAbsentWhere } from "@packages/utils/reconciliation-chargeback";

// The clauses are pinned by what they MEAN, not by which fields they mention: a field-name
// comparison stays green when `unset("fundsFrozenAt")` is inverted to
// `{ fundsFrozenAt: { isSet: true } }`, which is the same name and the opposite question,
// and it stays green when a comparison moves from lte: 0 to lte: 50000. So each clause is
// compared to its whole expected shape, operator and value included.
const UNSET = (field: string) => ({ OR: [{ [field]: null }, { [field]: { isSet: false } }] });

// The job's own text, with its comment lines removed, so a block can be pinned as a whole
// without the comments inside it standing between the lines that matter.
const jobCode = readFileSync(
  join(__dirname, "../../apps/order-service/src/jobs/order-lifecycle.job.ts"),
  "utf8",
)
  .split("\n")
  .filter((line) => !line.trim().startsWith("//"))
  .join("\n");

describe("the guards the refund sweep applies", () => {
  it("tests the case-hold fields as unset, and both of them", () => {
    expect(noCaseHoldsTheMoney()).toEqual({
      AND: [UNSET("fundsFrozenAt"), UNSET("openCaseId")],
    });
  });

  it("tests the chargeback-loss fields as absent, with the figure at or below zero", () => {
    // The lte: 0 arm is the half a field-name check cannot see: a loss of nothing is no
    // loss, and moving that bound would change which rows the sweep skips.
    expect(chargebackLossAbsentWhere()).toEqual({
      AND: [
        UNSET("chargebackLostAt"),
        {
          OR: [
            { chargebackLostMinor: null },
            { chargebackLostMinor: { isSet: false } },
            { chargebackLostMinor: { lte: 0 } },
          ],
        },
      ],
    });
  });

  it("tests the dispute stamp as unset, in the job's own clause", () => {
    // The clause is private to the job, so it is read where it is written - the whole line,
    // so a second condition written beside it reddens rather than hiding behind a substring.
    expect(jobCode).toContain(
      "const notAwaitingReconciliation = () => unset('needsReconciliationAt');",
    );
  });

  it("asks the sweep with exactly these four guards and no fifth, on either population arm", () => {
    // The whole selector, not one line of it: a guard added as a sibling condition beside
    // the AND array changes rows the sweep skips and would leave the page behind, and a
    // substring check on the AND line would not see it.
    //
    // The four, and why each is here rather than in the queue: notAwaitingReconciliation
    // is the dispute stamp - the bank is already pulling that money back; noCaseHoldsTheMoney
    // is a case holding the money, which is the only path allowed to refund it;
    // chargebackLossAbsentWhere is a loss the bank has already recorded, so a refund sent now
    // pays the buyer twice; and handPayoutUndeclaredWhere (row 1442) is a person's declaration
    // that the refund left by hand and was never recorded here - the same double pay from the
    // other direction. The sweep sends unattended, so a row carrying any of them is a row a
    // person has to look at before money moves again.
    //
    // Written out rather than compared against the helper the job calls: an assertion built
    // from the code it checks cannot fail, and this one is the only record of what the four
    // are. A fifth guard, or a fifth's absence, reds here.
    expect(jobCode).toContain(
      [
        "export const pendingRefundSweepWhere = (checkAfter: Date) => ({",
        "  status: 'Cancelled',",
        "  OR: [",
        "    { refundStatus: { in: ['pending', 'unverified'] } },",
        "    { AND: [unset('refundStatus'), { refundOwedMinor: { gt: 0 } }] },",
        "  ],",
        "  updatedAt: { lt: checkAfter },",
        "  AND: [",
        "    notAwaitingReconciliation(),",
        "    noCaseHoldsTheMoney(),",
        "    chargebackLossAbsentWhere(),",
        "    handPayoutUndeclaredWhere(),",
        "  ],",
        "});",
      ].join("\n"),
    );
  });

  it("leaves a hand refund out of the sweep: the row a refused send writes is not asked again", () => {
    // A refused send is `manual` (orders.ts, both doors): the provider answered that it will not
    // send this refund, so asking it again cannot change the answer, and the row belongs in the
    // queue in front of a person. The sweep's status list is the rows it keeps asking about, so a
    // `manual` added to it would put that row back on a loop that only fails again.
    const line = jobCode.split("\n").find((l) => l.includes("refundStatus: { in:")) as string;
    expect(line).toBeDefined();
    expect(line).toContain("'pending'");
    expect(line).toContain("'unverified'");
    expect(line).not.toContain("manual");
  });

  it("says which guard stopped the row, strongest first", () => {
    expect(refundSweepStoppedBy({})).toBeNull();
    expect(refundSweepStoppedBy(null)).toBeNull();
    expect(refundSweepStoppedBy({ needsReconciliationAt: new Date() })).toBe("disputeStamp");
    expect(refundSweepStoppedBy({ fundsFrozenAt: new Date() })).toBe("caseHold");
    expect(refundSweepStoppedBy({ openCaseId: "case-1" })).toBe("caseHold");
    expect(refundSweepStoppedBy({ chargebackLostAt: new Date() })).toBe("chargebackLoss");
    expect(refundSweepStoppedBy({ chargebackLostMinor: 25000 })).toBe("chargebackLoss");
    // The clause treats a figure at or below zero as no loss, and so does this.
    expect(refundSweepStoppedBy({ chargebackLostMinor: 0 })).toBeNull();
    // A row carrying both a loss and a stamp is a row the bank has already taken the money
    // back on: the provider answered, so the loss is the fact to report.
    expect(
      refundSweepStoppedBy({ chargebackLostAt: new Date(), needsReconciliationAt: new Date() }),
    ).toBe("chargebackLoss");
    expect(refundSweepWillNotAsk({ openCaseId: "case-1" })).toBe(true);
    expect(refundSweepWillNotAsk({})).toBe(false);
  });

  it("reads back only the stops this build knows", () => {
    for (const stop of REFUND_SWEEP_STOPS) expect(refundSweepStopNamed(stop)).toBe(stop);
    expect(refundSweepStopNamed("something else")).toBeNull();
    expect(refundSweepStopNamed(null)).toBeNull();
  });
});

describe("the sentence the sweep prints when one order's settlement throws", () => {
  // The catch wraps `settlePendingRefund`, whose writes span more than one transaction and several
  // bare writes on `db` - one of them outside any transaction - so the catch cannot name which write
  // threw; the error does, and that is what the line carries. What it must not do is print a sentence
  // a reader cannot tell apart from a provider refusing, which is what "Failed to reconcile refund
  // for order X" did. These cases read the job's text, so they pin the wording and cannot tell
  // whether it is true: the reason has to be right in the comment, not merely present in it.
  const catchLines = jobCode.split("\n");
  const says = catchLines.find((line) => line.includes("settlePendingRefund threw for order")) ?? "";
  const said = catchLines.find((line) => line.includes("const said = orderError instanceof Error")) ?? "";

  it("names the step that threw rather than a generic reconciliation failure", () => {
    expect(says).toContain("so its refund was not settled in this run");
    expect(says).toContain("${said}");
    expect(jobCode).not.toContain("Failed to reconcile refund for order");
  });

  it("carries the error's own message, which is where the write is named", () => {
    // `String(orderError)` would print "Error: <message>" and lose nothing, but `message` is what a
    // reader scans for, and the difference matters for an error whose name says nothing.
    expect(said).toContain("orderError.message");
    expect(said).toContain("String(orderError)");
  });

  it("keeps the count and the last failure the alert reports", () => {
    // This pins a source line and cannot tell whether the count is kept: the sweep's own
    // `records Failed for the run when one order threw` case holds that, and what is left for this
    // one is the wording. So it is a source-text pin by design, and it is stale on every rename -
    // which is why the rename that red `main` step 8 was this line and not a defect.
    expect(jobCode).toContain("tally.failed += 1;");
    expect(jobCode).toContain("lastFailure = `${order.id}: ${said}`;");
  });
});
