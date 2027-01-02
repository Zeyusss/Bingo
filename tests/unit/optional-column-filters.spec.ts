// The case sweep's clause builders live in a job module, which schedules its
// crons when it loads and builds a prisma client. Mocked here so the shapes can be
// asserted without either, the same way tests/unit/case-sweep.spec.ts does.
// The queue's listing clause lives in the orders controller, which builds a Stripe client at module
// load; the clause is a pure function and this file asserts what it selects, so the SDK is stubbed
// rather than a key being invented for a test. Same shape as admin-refund-queue.spec.ts.
jest.mock("stripe", () => class StripeMock {}, { virtual: true });
jest.mock('node-cron', () => ({ __esModule: true, default: { schedule: jest.fn(() => ({ stop: jest.fn() })) } }));
jest.mock('@packages/libs/prisma', () => ({ __esModule: true, default: {} }));
// The claim is what is under test here; the drain it hands the row to is proved elsewhere.
jest.mock("../../apps/order-service/src/utils/refund-obligations", () => ({
  ...jest.requireActual("../../apps/order-service/src/utils/refund-obligations"),
  drainRefundObligationBySession: jest.fn(async () => ({ outcome: "drained" })),
}));
jest.mock('@packages/libs/cron-lock', () => ({ acquireCronLock: jest.fn(async () => false) }));
jest.mock('@packages/libs/job-runs', () => ({ recordJobRun: jest.fn() }));
jest.mock('@packages/libs/logs/structured-logger', () => ({
  createLogger: () => ({ info: jest.fn(), warning: jest.fn(), error: jest.fn() }),
}));
jest.mock('../../apps/order-service/src/utils/case-decision', () => ({
  decideCase: jest.fn(),
  setFundsFrozen: jest.fn(),
}));

import { COD_METHOD_LABELS } from "@packages/utils/payment-method";
import { undeliveredCardWhere } from '../../apps/order-service/src/jobs/lifecycle-alert-filters';
import { receiptSweepQuery, receiptSweepWhere } from '../../apps/order-service/src/utils/receipt-reminder-filters';
// A filter on an optional column that uses a plain null matches nothing on
// Mongo, where an unwritten field is absent rather than null. The failure is
// silent: the query runs, returns no rows, and the feature does nothing. Three
// shipped bugs in one day were this exact shape - the confirmation sweep's due
// read, the logout token-version bump, and the admin resend - and each passed
// its unit tests, because a stubbed updateMany returns whatever the test told it
// to regardless of the filter.
//
// So the wheres are pure exported functions and this file asserts their clause
// shape without a database. A mocked prisma can never prove what a filter means.
import { prismaDouble } from "../helpers/prisma-double";
import { liveDisputeWhere } from "../../apps/order-service/src/utils/live-dispute";
// The refund queue's listing clause for a row that carries a recorded loss (row 1298). It lives
// with the queue it narrows rather than in packages/utils, because it is that queue's question.
import { listedAfterLossWhere } from "../../apps/order-service/src/controllers/order/orders";
import { notDeletedOptional, sameOptionalValueAsRead, unset } from "../../packages/libs/mongo/unset";
import { unclearedDriftWhere } from "../../packages/utils/payment-drift";
import {
  notReopenedFor,
  reopenRefundObligationForClearedLoss,
} from "../../apps/order-service/src/utils/refund-obligation-reopen";
import {
  recoveryEmailBackoffMs,
  recoveryEmailClaimWhere,
  recoveryEmailDueWhere,
  recoveryEmailPage,
} from "../../apps/order-service/src/utils/recovery-email-filters";
import {
  manualRefundNoticeClaimWhere,
  orderMarkClearWhere,
} from '../../apps/order-service/src/utils/case-order-filters';
import {
  giveUpWhere,
  leaseFree,
  resendableWhere,
  stillOwed,
} from "../../apps/order-service/src/utils/order-notify-filters";
import { tokenVersionGuard } from "../../apps/auth-service/src/utils/token-version-guard";
import {
  sellerDeliveryWhere,
  stampedOrderWhere,
  unclosedChargebackLossWhere,
} from "../../apps/order-service/src/utils/order-list-filters";
import { claimableOrderWhere, receiptConfirmClaimWhere } from "../../apps/order-service/src/utils/order-claim-filters";
import { cancelledAfterPaymentStampWhere } from "../../apps/order-service/src/utils/cancelled-after-payment";
import { refundDecidedAtAll } from "../../apps/order-service/src/utils/refund-obligations";
import {
  autoDecideWhere,
  handPayoutOverdueClaimWhere,
  handPayoutOverdueWhere,
  sweepAttemptClaimWhere,
} from "../../apps/order-service/src/jobs/case-sweep.job";
import { claimableCartWhere } from "../../apps/product-service/src/utils/cart-claim-filters";
import {
  disputeDecisionAbsentWhere,
  disputeDecisionPendingWhere,
} from "../../apps/order-service/src/utils/chargeback-order-writes";
import {
  disputeWritesInGraceWhere,
  disputeWritesLegacyWhere,
  disputeWritesSweepWhere,
} from "../../apps/order-service/src/utils/chargeback-writes-sweep";
// One copy of the wrapper, in tests/helpers: a refusal has to fail here rather than be read as a write
// with absent fields, and that property is pinned beside the helper.
import { providerRefundWrite } from "../helpers/provider-refund-write";
import { cancelRefundPriceArms } from "../../apps/order-service/src/utils/order-cancel";
import {
  refundRecordWhere,
  refundStatusPromotion,
  sameNumberAsRead,
} from "../../apps/order-service/src/utils/order-refund-record";
import { countsAsSale, netSaleOrderWhere, REFUND_DECIDED_STATES, saleOrderWhere } from "@packages/utils/order-status";
import {
  sellerLedgerCardEarningWhere,
  sellerLedgerCashEarningWhere,
  sellerLedgerChargebackDebitWhere,
  sellerLedgerReversalWhere,
  sellerLedgerStrandedCashWhere,
  sellerLedgerUnknownDirectionWhere,
} from "../../apps/order-service/src/utils/seller-ledger-repair-filters";
import {
  feeUnknownWithoutIntentWhere,
  orphanedFeeWhere,
  orphanedFeeWriteWhere,
  sessionSplitRowsWhere,
} from "../../apps/order-service/src/utils/platform-fee-repair-filters";
import { refundStateAllowsCancelWhere } from "@packages/utils/cancel-refusal";
import { buildSellerPaymentsWhere } from "../../apps/order-service/src/controllers/order/seller-payments";
import { ratingsWhere } from "../../apps/order-service/src/utils/ratings-window";
import { buyableProductWhere } from "@packages/libs/mongo/buyable-product";
import {
  claimableHelpRequestWhere,
  unnotifiedHelpRequestWhere,
  HELP_NOTIFY_RETRY_AFTER_MS,
  HELP_NOTIFY_WINDOW_MS,
} from "../../apps/order-service/src/utils/help-request-notify";
import { businessDayWhere } from "@packages/utils/day-window";
import { publicSellerClause, topShopWhere } from "../../apps/product-service/src/utils/shop-visibility-filters";
import { shopsToProcessWhere, verifiedSellerWhere } from "../../apps/seller-service/src/utils/shop-filters";
import { countOrderCasesWhere, orderIdEitherType } from "@packages/utils/order-case-rows";
import { liveVerifiedSellerIs, notDeletedRequired } from "@packages/libs/mongo/unset";
import { unfinishedWithdrawalsWhere } from "@packages/utils/seller-payout-destinations";
import { LEDGER_DIRECTION, RESERVATION_REFUND_STATES, SELLER_ENTRY } from "@packages/utils/seller-ledger";
import fs from "node:fs";
import path from "node:path";
import {
  chargebackLossAbsentWhere,
  chargebackLossRecordedWhere,
  chargebackLossStampWhere,
  chargebackWinClearWhere,
} from "@packages/utils/reconciliation-chargeback";
import { DISPUTE_RECONCILIATION_REASON } from "@packages/utils/reconciliation-reason";
import {
  chargebackLossOrphanFigureWhere,
  chargebackLossRepairWhere,
  disputeStampSweepWhere,
} from "../../apps/order-service/src/utils/dispute-stamp-sweep";
import {
  sellerMessagedCaseWhere,
  sellerMessagedClaimWhere,
} from "../../apps/chatting-service/src/seller-message-case";

// Every `{ field: null }` arm has to be paired with `{ field: { isSet: false } }`
// in the same OR, which is the shape unset() emits. Walking the built where
// catches a new clause that was written by hand with a bare null.
const bareNullArms = (node: any, path = "where"): string[] => {
  const out: string[] = [];
  const visit = (value: any, at: string) => {
    if (!value || typeof value !== "object") return;
    if (Array.isArray(value)) {
      value.forEach((item, i) => visit(item, `${at}[${i}]`));
      return;
    }
    if (Array.isArray(value.OR)) {
      const arms = value.OR.filter((arm: any) => arm && typeof arm === "object" && !Array.isArray(arm));
      const nullFields = arms
        .filter((arm: any) => Object.values(arm).length === 1 && Object.values(arm)[0] === null)
        .map((arm: any) => Object.keys(arm)[0]);
      const absentFields = arms
        .filter((arm: any) => {
          const only = Object.values(arm);
          return only.length === 1 && only[0] && typeof only[0] === "object" && (only[0] as any).isSet === false;
        })
        .map((arm: any) => Object.keys(arm)[0]);
      for (const field of nullFields) {
        if (!absentFields.includes(field)) out.push(`${at}.OR.${field}`);
      }
    }
    for (const [key, child] of Object.entries(value)) visit(child, `${at}.${key}`);
  };
  visit(node, path);
  return out;
};

describe("the refund clause the lost-webhook claim carries", () => {
  // The sweep that closes a charged order writes refundStatus "pending", so it
  // may only touch a row with no refund decision on it. The absent arm is
  // load-bearing: an order written before refundStatus existed has the field
  // absent, and `notIn` does not match an absent field on this client.
  it("asks for a decided refund state and for an absent column, with no bare null", () => {
    // The list is the shared one, so this pin moves with it: `manual_settled` joined it when the
    // decided list became the single answer to "is a refund on the record" (the case state the
    // readers needed, previously a special case in `hasRefundOnRecord`). The clause's shape is
    // what this case is about - a decided state or an absent column, never a bare null.
    expect(refundDecidedAtAll.OR).toEqual([
      {
        refundStatus: {
          notIn: ["pending", "manual", "manual_pending", "manual_settled", "refunded", "disputed", "unverified"],
        },
      },
      { refundStatus: { isSet: false } },
    ]);
    expect(bareNullArms(refundDecidedAtAll)).toEqual([]);
  });
});

describe("the promotion an order's own status is written through", () => {
  // Both writers of this clause - a case decision's recovery and the admin clear of
  // an unattributed refund - used to spell it out inline, so the two could answer the
  // same question differently. The absent arm is the half that goes missing: a row
  // written before checkout wrote refundStatus has the column absent, `notIn` does not
  // match an absent field on this client, and the promotion then silently skips the
  // one population it exists for.
  it("pins the figure it read and asks for a decided state or an absent column", () => {
    const promotion = refundStatusPromotion({ orderId: "order-1", refundedTotalMinor: 5000 });

    expect(promotion.where).toEqual({
      id: "order-1",
      refundedMinor: 5000,
      OR: [
        { refundStatus: { notIn: REFUND_DECIDED_STATES } },
        { refundStatus: { isSet: false } },
      ],
    });
    expect(bareNullArms(promotion.where)).toEqual([]);
  });

  // The value is the caller's own outcome: a route whose money is committed but not
  // confirmed says so rather than calling the order refunded.
  it("writes refunded, and pending only when the caller says the money has not settled", () => {
    expect(refundStatusPromotion({ orderId: "order-1", refundedTotalMinor: 5000 }).data).toEqual({
      refundStatus: "refunded",
    });
    expect(
      refundStatusPromotion({ orderId: "order-1", refundedTotalMinor: 5000, pending: true }).data,
    ).toEqual({ refundStatus: "pending" });
  });
});

describe("the claim completeOrders makes on an order it completes", () => {
  it("refuses a stamped order, and asks for an absent stamp column as well as a null one", () => {
    const where = claimableOrderWhere("order-1", ["pending_payment"]);

    expect(where).toEqual({
      id: "order-1",
      status: { in: ["pending_payment"] },
      AND: [unset("needsReconciliationAt")],
    });
    expect(bareNullArms(where)).toEqual([]);
  });

  // The one caller allowed through the stamp clears it in the same update that
  // claims the order, so there is no moment when the order is cleared and not
  // completed.
  it("lets the admin clear action through the stamp, and only that caller", () => {
    expect(claimableOrderWhere("order-3", ["abandoned"], { claimStampedOrder: true })).toEqual({
      id: "order-3",
      status: { in: ["abandoned"] },
    });
    expect(claimableOrderWhere("order-3", ["abandoned"]).AND).toEqual([
      unset("needsReconciliationAt"),
    ]);
  });

  it("claims only from the statuses the caller allows", () => {
    expect(claimableOrderWhere("order-2", ["pending_payment", "abandoned"]).status).toEqual({
      in: ["pending_payment", "abandoned"],
    });
  });
});

const now = new Date("2026-12-05T12:00:00.000Z");

describe("the confirmation sweep's filter", () => {
  it("matches an absent column, not only a null one, on every optional field it filters", () => {
    const where = stillOwed(now);

    expect(where.AND).toEqual([
      unset("notifiedAt"),
      unset("notifyAbandonedAt"),
      unset("refundStatus"),
      {
        OR: [
          { notifyLeaseUntil: { isSet: false } },
          { notifyLeaseUntil: null },
          { notifyLeaseUntil: { lt: now } },
        ],
      },
    ]);
    expect(bareNullArms(where)).toEqual([]);
  });

  it("leaves out the statuses that are not owed a confirmation", () => {
    expect(stillOwed(now).status).toEqual({ notIn: ["Cancelled", "abandoned", "pending_payment"] });
  });
});

describe("the admin resend's filter", () => {
  it("is the sweep's own conditions for one order", () => {
    const where = resendableWhere("6b13f28e8447711147fe1907", now);

    expect(where.id).toBe("6b13f28e8447711147fe1907");
    expect(where.AND).toEqual([unset("notifiedAt"), unset("refundStatus"), leaseFree(now)]);
    expect(bareNullArms(where)).toEqual([]);
  });

  it("refuses to queue an order the sweep would not mail", () => {
    expect(resendableWhere("o1", now).status).toEqual({
      notIn: ["Cancelled", "abandoned", "pending_payment"],
    });
    // isDeleted is required on orders, so a plain false is the right test, and
    // it closes the window between the route's read and its write.
    expect(resendableWhere("o1", now).isDeleted).toBe(false);
  });
});

describe("the stamp a cancelled order carries when its money is still with us", () => {
  // This builder is the row's own fix: a cancelled order whose card was taken and which was never
  // refunded is not "nothing to claim for". Both of its optional-column clauses are ORs of an
  // absent arm and a null one, and the figure clause carries a third arm - `lte: 0` - because a
  // negation does not match an absent field on this schema and ANDing an absence arm beside it
  // leaves the absent row dropped. Asserting the arms exactly is what makes the case bite: delete
  // either absence arm and the row it was written for stops matching.
  it("asks for an absent refund state and for an absent figure, as arms of the same OR", () => {
    const where = cancelledAfterPaymentStampWhere(["o1", "o2"]);

    expect(where.status).toBe("Cancelled");
    expect(where.id).toEqual({ in: ["o1", "o2"] });
    expect(where.OR).toEqual(unset("refundStatus").OR);
    expect(where.AND).toEqual([
      {
        OR: [
          { refundedMinor: null },
          { refundedMinor: { isSet: false } },
          { refundedMinor: { lte: 0 } },
        ],
      },
    ]);
    expect(bareNullArms(where)).toEqual([]);
  });
});

describe("the give-up's filter", () => {
  it("only lands on an order that is still out of attempts", () => {
    // Without the attempts clause a give-up decided from a read taken before an
    // admin resend re-abandons the order the resend just queued.
    expect(giveUpWhere(["o1", "o2"], 5)).toEqual({
      id: { in: ["o1", "o2"] },
      notifyAttempts: { gte: 5 },
    });
  });
});

describe("the logout token-version guard", () => {
  it("matches an absent column, which is how every account that never logged out is stored", () => {
    expect(tokenVersionGuard({}, 0)).toEqual(unset("tokenVersion"));
    expect(tokenVersionGuard({ tokenVersion: undefined }, 0)).toEqual(unset("tokenVersion"));
    expect(tokenVersionGuard({ tokenVersion: null }, 0)).toEqual(unset("tokenVersion"));
    expect(bareNullArms(tokenVersionGuard({}, 0))).toEqual([]);
  });

  it("guards on the exact version this call read when the row carries one", () => {
    expect(tokenVersionGuard({ tokenVersion: 4 }, 4)).toEqual({ tokenVersion: 4 });
    expect(tokenVersionGuard({ tokenVersion: 0 }, 0)).toEqual({ tokenVersion: 0 });
  });
});

describe("the seller order list's delivery filter", () => {
  it("pairs the null arm with the absent arm for Ordered, and the walker sees the pair", () => {
    const where = sellerDeliveryWhere({ shopId: "s1", isDeleted: false }, "Ordered");

    expect(where.shopId).toBe("s1");
    expect(where.AND).toEqual([
      {
        OR: [
          { deliveryStatus: "Ordered" },
          { deliveryStatus: null },
          { deliveryStatus: { isSet: false } },
        ],
      },
    ]);
    // The clause lives in utils so this walker can reach it: inline in the
    // handler, a bare null arm would never be seen by the one check for it.
    expect(bareNullArms(where)).toEqual([]);
  });

  it("keeps an existing AND that is a single clause instead of spreading it", () => {
    const where = sellerDeliveryWhere({ AND: { status: "Paid" } }, "Ordered");

    expect(Array.isArray(where.AND)).toBe(true);
    expect(where.AND).toHaveLength(2);
    expect(where.AND[1]).toEqual({ status: "Paid" });
    expect(bareNullArms(where)).toEqual([]);
  });

  it("leaves every other delivery word as a plain equality", () => {
    const where = sellerDeliveryWhere({ shopId: "s1" }, "Packed");

    expect(where).toEqual({ shopId: "s1", deliveryStatus: "Packed" });
    expect(where).not.toHaveProperty("AND");
  });
});

// Row 195: the shared clause is the other place this shape lives, and nothing
// asserted it. Every test above walks wheres built by the order and auth
// filters, so the absent arm could be deleted from notDeletedOptional itself and
// the suite stayed green - the constant is used by the catalogue readers, the
// storefront lookup and the stock reserve, all of which would then stop matching
// rows written before isDeleted existed.
describe("the shared not-deleted clause", () => {
  it("keeps both arms, so a row written before the field existed still matches", () => {
    expect(notDeletedOptional).toEqual({
      OR: [{ isDeleted: { not: true } }, { isDeleted: { isSet: false } }],
    });
  });

  it("has no unpaired null arm", () => {
    expect(bareNullArms(notDeletedOptional)).toEqual([]);
  });
});


it('card delivery clock accepts null and absent delivery status as a paired unset clause', () => {
  expect(bareNullArms(undeliveredCardWhere(Date.now()))).toEqual([]);
  expect(undeliveredCardWhere(0).AND).toEqual([
    { OR: [unset('deliveryStatus'), { deliveryStatus: { not: 'Delivered' } }] },
  ]);
});

describe("the COD receipt sweep's page", () => {
  it('reads the oldest delivery first, so a day-eight order cannot sit behind newer ones', () => {
    // The work is in the age bands, and the bands are applied after the read, so
    // the page has to arrive in age order. Without this the same hundred orders
    // under five days could occupy every run.
    expect(receiptSweepQuery().orderBy).toEqual({ deliveredAt: 'asc' });
    expect(receiptSweepQuery().take).toBe(100);
  });

  it('keeps the COD conditions and both arms of the dispute clause', () => {
    const where = receiptSweepWhere();
    // Both spellings, from the one vocabulary: a row written before the writers moved carries the
    // literal, and a row written after carries the channel.
    expect(where.paymentMethod).toEqual({ in: [...COD_METHOD_LABELS] });
    expect(where.status).toBe('Pending');
    expect(where.deliveryStatus).toBe('Delivered');
    expect(where.deliveredAt).toEqual({ not: null });
    expect(where.AND).toEqual([unset('deliveryDisputedAt')]);
});
});

// The reconciliation queue's clause. The opposite of every other clause in this
// file on purpose: `$ne: null` excludes a document that never carried the field,
// which is exactly what "a stamp is waiting" means - an absent field is an
// ordinary order. The assertion lives here because this is the file that would
// catch it being "fixed" into an isSet arm, which would list every order.
describe("the reconciliation queue filter", () => {
  it("asks for orders that carry a stamp, and only live ones", () => {
    expect(stampedOrderWhere()).toEqual({
      isDeleted: false,
      needsReconciliationAt: { not: null },
    });
  });

  it("lists an unclosed chargeback loss through the figure and the close stamp's absence", () => {
    // Row 4311. The close stamp is written by one route that refuses anything not Paid, so a
    // cancelled order carrying a loss never gets it: the clause asks the figure, and asks the stamp
    // the `unset()` way, because a bare null matches nothing on Mongo for a row that never carried it.
    expect(unclosedChargebackLossWhere()).toEqual({
      chargebackLostMinor: { gt: 0 },
      AND: [unset("chargebackLossClosedAt"), unset("refundStatus")],
    });
  });

  it("does not carry the unset() arms that would match an absent field", () => {
    const where = stampedOrderWhere();
    // An isSet: false arm, or a bare null, would match the orders that never
    // carried a stamp - the exact inversion of what this queue is for.
    expect(JSON.stringify(where)).not.toContain("isSet");
    expect(where.needsReconciliationAt).not.toBeNull();
});

});

describe("the case sweep's optional-column clauses", () => {
  it('claims an attempt against the absent column, not a null one', () => {
    // Every case written before the attempt count existed has the field absent, so
    // a plain `sweepAttempts: 0` claim would match nothing and the first attempt
    // would never be counted.
    expect(sweepAttemptClaimWhere('case-1', 0)).toEqual({
      id: 'case-1',
      AND: [unset('sweepAttempts')],
    });
    expect(bareNullArms(sweepAttemptClaimWhere('case-1', 0))).toEqual([]);
    // A case that has been tried claims on the count the run read.
    expect(sweepAttemptClaimWhere('case-1', 2)).toEqual({ id: 'case-1', sweepAttempts: 2 });
  });

  it('leaves a decided or escalated case out of the page through both arms', () => {
    const where = autoDecideWhere(new Date('2026-03-05T09:00:00Z'));
    // escalatedAt is the stamp the escalation writes for one round of the clock:
    // without its clause, a case that already reached an admin reaches them again on
    // every run. sweepGaveUpAt is deliberately absent - it is the old sweep's
    // give-up mark, nothing writes it, and the pass escalates those cases now.
    expect(where.AND).toEqual([unset('decidedAt'), unset('escalatedAt')]);
    expect(bareNullArms(where)).toEqual([]);
  });

  it('stamps the overdue clock against the absent column, not a null one', () => {
    // Every decided case written before the clock existed has the column absent, so a
    // plain `handPayoutOverdueAt: null` would match none of them and the stamp would
    // never land on the first row it was written for.
    const now = new Date('2026-03-05T09:00:00Z');
    const where = handPayoutOverdueWhere(now);
    expect(where.AND).toEqual([unset('handPayoutOverdueAt')]);
    expect(bareNullArms(where)).toEqual([]);
    // The claim names the case as the run read it, and the clock it read.
    const decidedAt = new Date('2026-03-04T08:00:00Z');
    const claim = handPayoutOverdueClaimWhere({
      id: 'case-1',
      status: 'decided',
      refundStatus: 'manual_pending',
      decidedAt,
    });
    expect(claim).toEqual({
      id: 'case-1',
      status: 'decided',
      refundStatus: 'manual_pending',
      decidedAt,
      AND: [unset('handPayoutOverdueAt')],
    });
    expect(bareNullArms(claim)).toEqual([]);
  });
});

describe("the claim a cart reminder sweep takes", () => {
  it("has no unpaired null arm on the columns it filters", () => {
    const where = claimableCartWhere("user-1", new Date("2026-12-06T14:00:00Z"));
    expect(bareNullArms(where)).toEqual([]);
  });

  it("keeps the dedupe and the lease in the write that claims, not a read before it", () => {
    const now = new Date("2026-12-06T14:00:00Z");
    const where: any = claimableCartWhere("user-1", now);
    const json = JSON.stringify(where);

    // Never mailed, or mailed more than a day ago.
    expect(json).toContain("2026-12-05T14:00:00.000Z");
    // Never claimed, or claimed by a run that died.
    expect(where.AND.some((clause: any) => JSON.stringify(clause).includes("emailLeaseUntil"))).toBe(true);
    expect(where.emailOptOut).toBe(false);
  });
});

/** The columns the recovery claim reads and writes, declared so the double refuses a typo. */
const ORDER_CLAIM_FIELDS = ["id", "status", "updatedAt", "recoveryEmailSentAt", "recoveryEmailAttempts"];

describe("the recovery-email sweep's page", () => {
  const cutoff = new Date('2026-03-05T09:00:00Z');

  it('bounds the page and prioritizes unchecked orders before retries', () => {
    // Unbounded, the read returned every abandoned order ever recorded and the run
    // was one SMTP round trip long for each of them.
    const page = recoveryEmailPage(cutoff);
    expect(page.take).toBe(50);
    expect(page.orderBy).toEqual([
      { recoveryEmailUnavailableAt: 'asc' }, { updatedAt: 'asc' }, { id: 'asc' },
    ]);
    expect(page.where.status).toBe('abandoned');
    expect(page.where.updatedAt).toEqual({ lt: cutoff });
  });

  it('keeps an order out once it has used every attempt, through both absent arms', () => {
    const where = recoveryEmailDueWhere(cutoff);
    expect(where.AND[0]).toEqual(unset('recoveryEmailSentAt'));
    expect(where.AND[1].OR).toEqual(
      expect.arrayContaining([
        { recoveryEmailAttempts: null },
        { recoveryEmailAttempts: { isSet: false } },
        { recoveryEmailAttempts: { lt: 4 } },
      ]),
    );
  });

  it('claims the attempt on the count the run read, and only on an unsent order', () => {
    // A count of 0 is both the absent field and an explicit 0, and the page reads
    // both. Pinned to the two absent arms alone, the claim agreed with neither an
    // explicit 0 nor with the page, so a row holding 0 was read on every run and
    // never claimed: no send, and its count never moved.
    expect(recoveryEmailClaimWhere('o1', 0)).toEqual({
      id: 'o1',
      AND: [
        unset('recoveryEmailSentAt'),
        {
          OR: [
            { recoveryEmailAttempts: null },
            { recoveryEmailAttempts: { isSet: false } },
            { recoveryEmailAttempts: 0 },
          ],
        },
      ],
    });
    expect(recoveryEmailClaimWhere('o1', 2)).toEqual({
      id: 'o1',
      AND: [unset('recoveryEmailSentAt'), { recoveryEmailAttempts: 2 }],
    });
  });

  it('claims a row that never carried a count and a row holding an explicit 0, as two different rows', async () => {
    // The clause shape above can agree with either version of the claim. This case
    // is the one that decides it: the two rows are seeded as different rows, and a
    // write that matched nothing answers { count: 0 } without the test saying so.
    const unsent = {
      status: 'abandoned',
      updatedAt: new Date('2026-03-01T00:00:00Z'),
      recoveryEmailSentAt: null,
    };
    const double = prismaDouble({ orders: ORDER_CLAIM_FIELDS }, {
      orders: [
        { ...unsent, id: 'absent' },
        { ...unsent, id: 'explicit-zero', recoveryEmailAttempts: 0 },
        { ...unsent, id: 'moved', recoveryEmailAttempts: 2 },
      ],
    });

    const claim = async (id: string) =>
      double.client.orders.updateMany({
        where: recoveryEmailClaimWhere(id, 0),
        data: { recoveryEmailAttempts: 1 },
      });

    expect(await claim('absent')).toEqual({ count: 1 });
    expect(await claim('explicit-zero')).toEqual({ count: 1 });
    // The count moves, which is the half that was silently dead: the row was read
    // every run and its count never advanced.
    expect(double.rows.orders.find((row) => row.id === 'explicit-zero')).toMatchObject({
      recoveryEmailAttempts: 1,
    });
    expect(double.rows.orders.find((row) => row.id === 'absent')).toMatchObject({
      recoveryEmailAttempts: 1,
    });
    // A row that already carries a count this run did not read is still refused,
    // or the claim stops being a compare-and-set.
    expect(await claim('moved')).toEqual({ count: 0 });
    expect(double.rows.orders.find((row) => row.id === 'moved')).toMatchObject({
      recoveryEmailAttempts: 2,
    });
  });

  it('waits longer after each failure, and never longer than the last step', () => {
    expect(recoveryEmailBackoffMs(0)).toBe(0);
    expect(recoveryEmailBackoffMs(1)).toBe(30 * 60 * 1000);
    expect(recoveryEmailBackoffMs(3)).toBe(6 * 60 * 60 * 1000);
    expect(recoveryEmailBackoffMs(99)).toBe(6 * 60 * 60 * 1000);
  });
});

describe("the decision's clear of the order's case mark", () => {
  // The mark is orders.openCaseId, which setFundsFrozen writes as the case's id. A
  // guard built from the case row instead is empty - that row has no openCaseId -
  // and the write it was meant to guard runs by id alone, which is what this shape
  // exists to catch. A stubbed updateMany cannot: it returns whatever the test says.
  it('pins this case, and also matches an order that carries no mark at all', () => {
    expect(orderMarkClearWhere('order-1', 'case-1')).toEqual({
      id: 'order-1',
      OR: [{ openCaseId: 'case-1' }, unset('openCaseId')],
    });
  });

  it('is not the unguarded by-id write it would compile to if the pin were empty', () => {
    expect(orderMarkClearWhere('order-1', 'case-1')).not.toEqual({ id: 'order-1' });
    expect(JSON.stringify(orderMarkClearWhere('order-1', 'case-1'))).toContain('case-1');
  });
});

// Row 462: the clear that closes an order for a provider-only refund writes the
// amount on the order. refundedMinor is optional and has other writers, so the
// clause has to match the three shapes "nothing refunded" has on Mongo, and the
// three shapes "a number was recorded" has - which is a compare-and-set on the
// number it read, not a blind assignment over it.
describe("the refund the reconciliation clear records on the order", () => {
  it('matches an absent, null or zero refundedMinor when the order records nothing', () => {
    const write = providerRefundWrite({ recordedMinor: 0, refundedMinor: 30000 });

    expect(write.recordsMoney).toBe(true);
    expect(write.data).toEqual({
      refundStatus: 'refunded',
      refundOwedMinor: null, refundSettledBaseMinor: null,
      refundedMinor: 30000,
    });
    expect(write.where).toEqual({
      OR: [...unset('refundedMinor').OR, { refundedMinor: 0 }],
    });
    // The walker's rule: every bare null arm is paired with isSet: false. The
    // third arm here is the plain zero, which is a value and not an absence.
    expect(bareNullArms(write.where)).toEqual([]);
  });

  it('pins the amount it read when the order already records some of it', () => {
    const write = providerRefundWrite({ recordedMinor: 10000, refundedMinor: 30000 });

    expect(write.where).toEqual({ refundedMinor: 10000 });
    expect(write.data).toEqual({
      refundStatus: 'refunded',
      refundOwedMinor: null, refundSettledBaseMinor: null,
      refundedMinor: 30000,
    });
  });

  it('adds no amount when the record already covers the refund', () => {
    const write = providerRefundWrite({ recordedMinor: 30000, refundedMinor: 30000 });

    expect(write.recordsMoney).toBe(false);
    expect(write.where).toBeNull();
    expect(write.data).toEqual({ refundStatus: 'refunded', refundOwedMinor: null, refundSettledBaseMinor: null });
  });
});

// The seller-ledger repair pass reads the orders whose refund settled while the wallet
// still holds the earning. A settled partial refund leaves the order's status where it
// was, and on an order checkout never gave one that is no field at all - so the absence
// has to come from unset() and not from a negation, which matches nothing on it. The
// first version of this clause negated the reservation states and dropped every such
// order: measured, NOT-in 0 matches, notIn 0, `refundStatus: null` 0, `isSet: false` 1.
describe("the seller ledger repair selection", () => {
  const partialArm = (where: any) => where.OR.find((arm: any) => arm.refundedMinor);

  it("keeps an order whose refundStatus was never written", () => {
    const where: any = sellerLedgerReversalWhere();
    expect(partialArm(where).OR).toEqual([
      { refundStatus: { notIn: [...RESERVATION_REFUND_STATES] } },
      ...unset("refundStatus").OR,
    ]);
    // Every absence in the where is the unset() pair, never a bare null on its own.
    expect(bareNullArms(where)).toEqual([]);
  });

  it("excludes the reservation states without negating the column as a whole", () => {
    const where: any = sellerLedgerReversalWhere();
    expect(partialArm(where).OR).toContainEqual({
      refundStatus: { notIn: ["manual_pending", "pending", "manual", "unverified"] },
    });
    // `NOT: { refundStatus: { in: [...] } }` matches no row when the field is absent.
    expect(JSON.stringify(where)).not.toContain('"NOT"');
  });

  it("still reads a full refund, whose amount can be absent", () => {
    const where: any = sellerLedgerReversalWhere();
    expect(where.OR[0]).toEqual({ refundStatus: "refunded" });
  });
});

describe("the platform-fee repair selection", () => {
  // Measured on a twelve-row database: eleven rows with the marker absent and one hand-made
  // explicit null. The plain `platformFeeRecordedAt: null` filter matched exactly one row -
  // the hand-written null - so the repair printed the two nulls as its whole population and
  // every real orphan stayed invisible. In report-only mode that reads as "nothing to
  // repair" rather than "this query is broken", which is the worst way for it to fail.
  it("matches an order whose marker was never written", () => {
    const where: any = orphanedFeeWhere();
    expect(where.AND).toContainEqual(unset("platformFeeRecordedAt"));
    expect(where.AND).toContainEqual({ platformFeeMinor: 0 });
    expect(bareNullArms(where)).toEqual([]);
  });

  it("guards the write on the same two facts it selected on", () => {
    const where: any = orphanedFeeWriteWhere("o1");
    expect(where.id).toBe("o1");
    expect(where.AND).toContainEqual(unset("platformFeeRecordedAt"));
    expect(where.AND).toContainEqual({ platformFeeMinor: 0 });
    expect(bareNullArms(where)).toEqual([]);
  });

  it("narrows to one session only when it is asked to", () => {
    expect((orphanedFeeWhere() as any).AND).not.toContainEqual({ sessionId: expect.anything() });
    expect((orphanedFeeWhere("s1") as any).AND).toContainEqual({ sessionId: "s1" });
  });

  // The population the repair cannot reach. A paid row with no recorded fee and no intent is
  // counted as an unknown fee in the seller's wallet (feeUnknownForShop) and no intent holds an
  // amount for it, so the repair walks past it and the run has to name it instead. The intent
  // arm is asserted as unset(), not as a bare null: an intent that was never written is absent,
  // and `{ paymentIntentId: null }` alone matches nothing on a real database.
  it("names the paid rows no intent can price, and asks for an absent intent as well as a null one", () => {
    const where: any = feeUnknownWithoutIntentWhere();
    expect(where.AND).toContainEqual(unset("platformFeeRecordedAt"));
    expect(where.AND).toContainEqual({ platformFeeMinor: 0 });
    expect(where.AND).toContainEqual({ status: "Paid" });
    expect(where.AND).toContainEqual({ isDeleted: false });
    expect(where.AND).toContainEqual(unset("paymentIntentId"));
    expect(bareNullArms(where)).toEqual([]);
  });

  it("selects rows the repair's own filter cannot reach, so the two populations never overlap", () => {
    expect((orphanedFeeWhere() as any).AND).toContainEqual({ paymentIntentId: { not: null } });
    expect((feeUnknownWithoutIntentWhere() as any).AND).toContainEqual(unset("paymentIntentId"));
  });

  it("narrows the unpriced population to one session only when it is asked to", () => {
    expect((feeUnknownWithoutIntentWhere() as any).AND).not.toContainEqual({
      sessionId: expect.anything(),
    });
    expect((feeUnknownWithoutIntentWhere("s1") as any).AND).toContainEqual({ sessionId: "s1" });
  });
});

describe("the platform-fee repair's split population", () => {
  // The checkout could filter the split on pending_payment because it ran at mint. The repair
  // runs after the buyer paid, so a status arm selects nothing for every order it exists for.
  // An isDeleted arm drops a sibling that held its share at mint, and the survivor then takes
  // the whole fee. The clause is pinned by exact equality so either arm coming back fails here.
  it("is the session's unrecorded rows or rows carrying this intent, and nothing else", () => {
    expect(sessionSplitRowsWhere("s1", "pi_1")).toEqual({
      sessionId: "s1",
      OR: [
        { AND: [unset("platformFeeRecordedAt"), { platformFeeMinor: 0 }] },
        { paymentIntentId: "pi_1" },
      ],
    });
  });

  it("goes through unset() for the optional marker, never a bare null", () => {
    expect(bareNullArms(sessionSplitRowsWhere("s1", "pi_1"))).toEqual([]);
  });
});

describe("the claim a hand refund's notice is sent under", () => {
  it("matches only an unstamped row of that order, and never rewrites the status", () => {
    // The notice goes out after the decision commits, and a second run of anything
    // that reaches this row must find it stamped and say nothing. A plain null filter
    // would match neither an absent nor a null column on Mongo, so the claim would
    // never win and nobody would be told the money is owed.
    expect(manualRefundNoticeClaimWhere("order-1")).toEqual({
      id: "order-1",
      refundStatus: "manual_pending",
      AND: [unset("refundNotifiedAt")],
    });
  });
});

describe("the cases one seller message may be stamped on", () => {
  // The stamp says "the seller wrote about this order", so the read has to be
  // the buyer's case at that shop, still waiting, and not already stamped. A
  // plain null on sellerMessagedAt would match nothing on Mongo, and the read
  // would return every waiting case - which the rule reads as "more than one",
  // so the feature would silently never stamp.
  it("asks for the buyer's waiting case at that shop, with no bare null", () => {
    const where = sellerMessagedCaseWhere("buyer-1", "shop-1");

    expect(where).toEqual({
      userId: "buyer-1",
      shopId: "shop-1",
      status: "awaiting_seller",
      AND: [unset("sellerMessagedAt")],
    });
    expect(bareNullArms(where)).toEqual([]);
  });

  it("claims the stamp on the field it sets, and asks for nothing else", () => {
    expect(sellerMessagedClaimWhere("case-1")).toEqual({
      id: "case-1",
      AND: [unset("sellerMessagedAt")],
    });
    expect(bareNullArms(sellerMessagedClaimWhere("case-1"))).toEqual([]);
  });
});

describe("the marker a committed dispute decision carries", () => {
  // The one place in the tree where absent and null are two different facts, and the pair is
  // asked for separately on purpose. An explicit null is a decision that was committed and
  // never applied to its orders - a hard crash, which runs no catch and writes no queue
  // entry. An absent marker is a row decided before the column existed, and it cannot be
  // told apart from one whose writes finished. unset() merges the two, so it must not be
  // used here: a sweep that merged them would re-apply a decision to orders that already
  // carry it, or silently never repair anything. Measured on a real mongod through this
  // client: { isSet: false } matches absent only, { isSet: true, equals: null } matches the
  // explicit null alone.
  it("names the explicit null alone, which is the crash set", () => {
    expect(disputeDecisionPendingWhere()).toEqual({
      ordersWrittenAt: { isSet: true, equals: null },
    });
  });

  it("names the absent marker alone, which is the set nothing else would mention", () => {
    expect(disputeDecisionAbsentWhere()).toEqual({ ordersWrittenAt: { isSet: false } });
    expect(disputeWritesLegacyWhere()).toEqual({
      state: { in: ["won", "lost", "closed_other"] },
      ordersWrittenAt: { isSet: false },
    });
  });

  it("keeps that clause in the page and in the count of what the run skipped", () => {
    const cutoff = new Date("2026-12-10T12:00:00Z");

    expect(disputeWritesSweepWhere(cutoff)).toEqual({
      state: { in: ["won", "lost", "closed_other"] },
      ordersWrittenAt: { isSet: true, equals: null },
      decidedAt: { lte: cutoff },
    });
    expect(disputeWritesInGraceWhere(cutoff)).toEqual({
      state: { in: ["won", "lost", "closed_other"] },
      ordersWrittenAt: { isSet: true, equals: null },
      decidedAt: { gt: cutoff },
    });
    // No bare null arm anywhere: the two facts are told apart by the isSet arms, and a
    // { field: null } arm is the same filter only by accident of this client's compiling.
    expect(bareNullArms(disputeWritesSweepWhere(cutoff))).toEqual([]);
    expect(bareNullArms(disputeWritesInGraceWhere(cutoff))).toEqual([]);
  });
});

describe("the where a refund record is written with", () => {
  // The write that records a refund is priced from the figures a request read,
  // and the where is what stops a stale read from landing a record priced from
  // it: it pins the status the row was re-read in and both figures the record is
  // capped by. That pin lived inline in the controller, where nothing could walk
  // it - replacing its absence arm with a bare `{ refundStatus: null }` left the
  // whole suite green, because the fake transaction answers whatever it is told.
  //
  // Both shapes are on the orders collection. Checkout writes `refundStatus: null`
  // when it creates the order, so a bare null would match those rows, but orders
  // created before that write carry the column absent, and a bare null matches
  // neither shape on this client. So the arm is spelled the way unset()
  // spells it, and this asserts the document exactly rather than checking for the
  // presence of a clause.
  it("pins the status it read, and asks for an absent column when the row had none", () => {
    const where = refundRecordWhere({
      orderId: "order-1",
      statusAsRead: null,
      refundedMinor: 0,
      refundSettledMinor: null,
    });

    expect(where).toEqual({
      id: "order-1",
      AND: [
        { OR: [{ refundStatus: null }, { refundStatus: { isSet: false } }] },
        { refundedMinor: 0 },
        { OR: [{ refundSettledMinor: null }, { refundSettledMinor: { isSet: false } }] },
      ],
    });
    expect(bareNullArms(where)).toEqual([]);
  });

  it("binds the status as read when the row had one, and rounds both figures", () => {
    const where = refundRecordWhere({
      orderId: "order-2",
      statusAsRead: "pending",
      refundedMinor: 4999.6,
      refundSettledMinor: 2500,
    });

    expect(where).toEqual({
      id: "order-2",
      AND: [{ refundStatus: "pending" }, { refundedMinor: 5000 }, { refundSettledMinor: 2500 }],
    });
    expect(bareNullArms(where)).toEqual([]);
  });

  // The figure arm on its own: absent and zero both price at zero, so a write
  // pinned to an absent figure that asked for zero would never land, and the
  // queue would refuse every settle on a row that had never seen a refund.
  it("keeps an absent figure distinct from a zero one", () => {
    expect(sameNumberAsRead("refundSettledMinor", null)).toEqual({
      OR: [{ refundSettledMinor: null }, { refundSettledMinor: { isSet: false } }],
    });
    expect(sameNumberAsRead("refundSettledMinor", 0)).toEqual({ refundSettledMinor: 0 });
  });
});

describe("the arms a cancellation carries when it prices a refund", () => {
  // The cancellation writes a queued cap and the base it was measured from, both computed
  // from the caller's row. The arms that pin them are the only thing stopping a settlement
  // that lands between the read and the write from leaving a cap priced from a figure the
  // row has moved past - so the shape has to be asserted, not assumed, and the absence of a
  // figure has to be spelled the way unset() spells it.
  it("pins both figures it prices from, in whichever shape the row holds them", () => {
    expect(cancelRefundPriceArms({ status: "Paid", refundedMinor: 0 })).toEqual([
      { refundedMinor: 0 },
      { OR: [{ refundSettledMinor: null }, { refundSettledMinor: { isSet: false } }] },
    ]);
    expect(
      cancelRefundPriceArms({ status: "Paid", refundedMinor: 5000, refundSettledMinor: 2500 }),
    ).toEqual([{ refundedMinor: 5000 }, { refundSettledMinor: 2500 }]);
    expect(bareNullArms({ AND: cancelRefundPriceArms({ status: "Paid", refundedMinor: 0 }) })).toEqual([]);
  });

  // Scoped to the write that prices something. A lost payment's write records nulls and reads
  // neither figure, and an order that was never paid gets no refund columns at all; an arm
  // there would refuse a cancellation over a number the write never uses.
  it("carries no figure arm on a write that prices nothing", () => {
    expect(cancelRefundPriceArms({ status: "pending_payment", refundedMinor: 0 })).toEqual([]);
    expect(
      cancelRefundPriceArms({ status: "Paid", chargebackLostAt: new Date("2026-01-01T00:00:00Z"), refundedMinor: 0 }),
    ).toEqual([]);
    expect(cancelRefundPriceArms({ status: "Paid", chargebackLostMinor: 25000, refundedMinor: 0 })).toEqual([]);
  });
});

// Row 1636. The claim that re-opens a refund obligation after a reversed loss asks whether
// this dispute has already re-opened the row. `reopenedByDisputeIds` is an array with a
// default, so a row written before the field existed has it absent - and on Mongo a bare
// negation matches nothing there. That is the silent shape this file exists for: the claim
// would match no existing row, the re-open would do nothing, and nothing would say so.

/**
 * A client that validates the filter the way Prisma does, then applies it.
 *
 * The validation is the point: an array field accepts has / hasSome / hasEvery / isEmpty, and
 * anything else - isSet above all - is rejected before a document is touched, which is exactly
 * what the real client does and what a hand-written double never did.
 */
const validatingObligationClient = (rows: any[]) => {
  const db: any = { docs: rows.map((row) => ({ ...row })) };
  const ARRAY_FILTERS = new Set(["has", "hasSome", "hasEvery", "isEmpty", "equals", "in", "notIn", "not"]);
  const validate = (where: any) => {
    for (const [key, value] of Object.entries(where ?? {})) {
      if (key === "OR" || key === "AND" || key === "NOT") {
        const list = Array.isArray(value) ? value : [value];
        list.forEach(validate);
        continue;
      }
      if (value && typeof value === "object" && !Array.isArray(value)) {
        for (const filter of Object.keys(value as any)) {
          if (!ARRAY_FILTERS.has(filter)) {
            throw new Error(`Unknown argument \`${filter}\`. Available options are marked with ?.`);
          }
        }
      }
    }
  };
  const matches = (doc: any, where: any): boolean => {
    for (const [key, value] of Object.entries(where ?? {})) {
      if (key === "OR") return (value as any[]).some((arm) => matches(doc, arm));
      if (key === "AND") return (value as any[]).every((arm) => matches(doc, arm));
      if (key === "NOT") return !matches(doc, value);
      if (value && typeof value === "object" && !Array.isArray(value)) {
        const filter: any = value;
        // Absent is not empty. The real client's `isEmpty: true` matches a list that is present
        // and empty, and does not match a document where the field is absent at all
        // (prisma/prisma#24604), so the double has to keep the two apart or a case built on it
        // proves nothing about a legacy row.
        const absent = doc[key] === undefined;
        const held: any[] = Array.isArray(doc[key]) ? doc[key] : [];
        if ("isEmpty" in filter) {
          const isEmptyForTheClient = !absent && held.length === 0;
          if ((filter.isEmpty === true) !== isEmptyForTheClient) return false;
        }
        if ("has" in filter && !held.includes(filter.has)) return false;
        continue;
      }
      if (doc[key] !== value) return false;
    }
    return true;
  };
  db.orders = { findMany: async () => [{ id: "order-1", sessionId: "s1" }] };
  // The re-open reads the session's cases through the both-types reader, and no case on this
  // order stands on it: an empty reply is the whole store this case needs.
  db.order_cases = { aggregateRaw: async () => [], findMany: async () => [] };
  db.refund_obligations = {
    updateMany: async ({ where, data }: any) => {
      validate(where);
      let count = 0;
      for (const doc of db.docs) {
        if (!matches(doc, where)) continue;
        doc.status = data.status;
        if (data.reopenedByDisputeIds?.push) {
          doc.reopenedByDisputeIds = [...(doc.reopenedByDisputeIds ?? []), data.reopenedByDisputeIds.push];
        }
        count += 1;
      }
      return { count };
    },
  };
  return db;
};

describe("the re-open claim's already-reopened filter", () => {
  // This case used to assert the shape of the where with toEqual, including
  // { reopenedByDisputeIds: { isSet: false } } - and that is how the bug shipped. A spec that
  // asserts the shape of a filter can never see a filter the database rejects: isSet is a
  // scalar filter and the field is String[] @default([]), so Prisma threw "Unknown argument
  // isSet" on every reinstatement, the handler caught it, and the spec stayed green.
  //
  // So the claim is driven through a client that validates the where the way Prisma does, and
  // the assertion is about what happened to the row. Reverting isEmpty to isSet makes this
  // throw rather than pass.
  it("re-opens a drained obligation written before the field existed", async () => {
    const db = validatingObligationClient([{ sessionId: "s1", status: "drained" }]);

    const result = await reopenRefundObligationForClearedLoss(db, {
      orderIds: ["order-1"],
      disputeId: "dp_1",
    });

    expect(result.reopened).toEqual([{ sessionId: "s1", outcome: "drained" }]);
    expect(db.docs).toEqual([
      { sessionId: "s1", status: "held", reopenedByDisputeIds: ["dp_1"] },
    ]);
  });

  it("re-opens a drained obligation whose list is present and empty", async () => {
    // The other population: rows written since the field existed carry `[]`. An empty list is
    // matched by the negation too, so this case pins the population rather than the arm.
    const db = validatingObligationClient([
      { sessionId: "s1", status: "drained", reopenedByDisputeIds: [] },
    ]);

    const result = await reopenRefundObligationForClearedLoss(db, {
      orderIds: ["order-1"],
      disputeId: "dp_1",
    });

    expect(result.reopened).toEqual([{ sessionId: "s1", outcome: "drained" }]);
    expect(db.docs[0]).toEqual({
      sessionId: "s1",
      status: "held",
      reopenedByDisputeIds: ["dp_1"],
    });
  });

  it("leaves a row this dispute already re-opened alone, and says why", async () => {
    const db = validatingObligationClient([
      { sessionId: "s1", status: "drained", reopenedByDisputeIds: ["dp_1"] },
    ]);

    const result = await reopenRefundObligationForClearedLoss(db, {
      orderIds: ["order-1"],
      disputeId: "dp_1",
    });

    expect(result.reopened).toEqual([]);
    expect(result.skipped).toHaveLength(1);
    expect(db.docs[0]).toEqual({
      sessionId: "s1",
      status: "drained",
      reopenedByDisputeIds: ["dp_1"],
    });
  });

  it("names the dispute it is asked about, not a fixed one", () => {
    expect(JSON.stringify(notReopenedFor("dp_2"))).toContain("dp_2");
    expect(JSON.stringify(notReopenedFor("dp_2"))).not.toContain("dp_1");
  });
});

// The drift row's own clearance: `clearedAt` is optional and the writer produces both shapes - the
// stamp creates the row with no field at all, and the clear writes an explicit null on a row that
// is re-stamped. Only the two-arm form matches both, which is why this clause goes through unset()
// rather than a null literal.
describe("the filter a drift reader puts on clearedAt", () => {
  it("asks for the absent column as well as the null one, and for nothing else", () => {
    const where = unclearedDriftWhere();
    expect(where).toEqual(unset("clearedAt"));
    expect(bareNullArms({ OR: [where] })).toEqual([]);
  });
});

// The buyer's receipt confirmation. This where shipped matching zero rows: it asked for
// `deliveryConfirmedAt: null` at the top level, and checkout never writes that field at all, so on
// every order the app creates the claim matched nothing and the confirmation answered 409. It is
// the example unset.ts documents, and the reason this file exists.
describe("the claim the buyer's receipt confirmation makes", () => {
  it("asks for both optional columns in the absent-or-null form", () => {
    const where: any = receiptConfirmClaimWhere("order-1", { columnDeliveryStatus: "Delivered", stateVersion: 7 });

    expect(where.AND).toEqual([unset("deliveryConfirmedAt"), unset("deliveryDisputedAt")]);
    // No bare null on an optional column anywhere in it: that is the shape that matched nothing.
    expect(bareNullArms(where)).toEqual([]);
    expect(where.deliveryConfirmedAt).toBeUndefined();
    expect(where.deliveryDisputedAt).toBeUndefined();
  });

  it("keeps the guards that are not about an optional column plain", () => {
    // The step pin is the column at the value the read saw - plain equality, because the column is a
    // required column and a row always has one. The version pin beside it is conditional: it is
    // written only when the read had a number, so a row whose column is not a number is still pinned
    // by the step rather than left unpinned.
    const where: any = receiptConfirmClaimWhere("order-1", { columnDeliveryStatus: "Delivered", stateVersion: 7 });

    expect(where.id).toBe("order-1");
    expect(where.deliveryStatus).toBe("Delivered");
    expect(where.stateVersion).toBe(7);
    expect(where.status).toEqual({ notIn: ["Cancelled", "Paid"] });
  });

  it("pins the column without a version when the read had no number", () => {
    const where: any = receiptConfirmClaimWhere("order-1", { columnDeliveryStatus: "Shipped", stateVersion: null });

    expect(where.deliveryStatus).toBe("Shipped");
    expect(where.stateVersion).toBeUndefined();
  });

  it("pins the column the gate read, not the step it accepted, so the lagging row still heals", () => {
    // #2400's whole point: the gate accepts on the log's head ("Delivered") while the column lags
    // ("Shipped"). The claim pins the column at what it held, so the write lands on that row and the
    // heal happens - and it still refuses a row whose step was reversed after the read, because the
    // reversal moves the same column this clause pins.
    const where: any = receiptConfirmClaimWhere("order-1", { columnDeliveryStatus: "Shipped", stateVersion: 12 });

    expect(where.deliveryStatus).toBe("Shipped");
    expect(where.deliveryStatus).not.toBe("Delivered");
    expect(where.stateVersion).toBe(12);
  });

  it("matches an absent column through unset rather than a bare null", () => {
    const where: any = receiptConfirmClaimWhere("order-1", { columnDeliveryStatus: null });

    expect(where.deliveryStatus).toBeUndefined();
    expect(bareNullArms(where)).toEqual([]);
  });
});

// The model's own field list, read from the schema, so a case here and the double it runs
// against cannot invent a column the table does not have.
const PRISMA_SCHEMA = fs.readFileSync(path.join(__dirname, "../../prisma/schema.prisma"), "utf8");
const modelFields = (model: string): string[] => {
  const body = PRISMA_SCHEMA.match(new RegExp(`model ${model} \\{([\\s\\S]*?)\\n\\}`));
  if (!body) throw new Error(`model ${model} not found in prisma/schema.prisma`);
  return body[1]
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith("//") && !line.startsWith("@@"))
    .map((line) => line.split(/\s+/)[0]);
};
const ORDER_FIELDS = modelFields("orders");
const idsWhere = async (db: any, where: any): Promise<string[]> =>
  (await db.client.orders.findMany({ where })).map((row: any) => row.id).sort();

// The chargeback loss clauses decide whether money the bank took is recorded, so these cases
// assert the population each clause selects rather than the shape of the clause. Every row
// below is one the table can hold: an absent column, an explicit null, a zero, a negative, a
// figure with no marker, a marker with no figure, and a dispute identity. This is coverage for
// builders nothing asserted before, not a defect class of its own.
describe("the chargeback loss filters, on the rows they turn on", () => {
  const ORDER = (id: string, extra: Record<string, any> = {}) => ({
    id,
    paymentIntentId: "pi_1",
    isDeleted: false,
    ...extra,
  });
  const LOST_AT = new Date("2026-12-01T00:00:00Z");

  it("selects the rows with no loss recorded, and none that carry a figure or a date", async () => {
    const db = prismaDouble({ orders: ORDER_FIELDS }, {
      orders: [
        ORDER("never-stamped"),
        ORDER("explicit-nulls", { chargebackLostAt: null, chargebackLostMinor: null }),
        ORDER("zero", { chargebackLostMinor: 0 }),
        ORDER("negative", { chargebackLostMinor: -5 }),
        ORDER("dated", { chargebackLostAt: LOST_AT }),
        ORDER("amount-only", { chargebackLostMinor: 250 }),
      ],
    });

    // The two rows whose columns are absent or null are the ones a plain `null` filter loses,
    // and the two whose figure is zero or negative are not losses either - the roll-up reads
    // them as nothing.
    expect(await idsWhere(db, chargebackLossAbsentWhere())).toEqual([
      "explicit-nulls",
      "negative",
      "never-stamped",
      "zero",
    ]);
  });

  it("selects the rows the bank has taken money back on, by date, figure or identity", async () => {
    const db = prismaDouble({ orders: ORDER_FIELDS }, {
      orders: [
        ORDER("never-stamped"),
        ORDER("explicit-null-at", { chargebackLostAt: null, chargebackLostMinor: 0 }),
        ORDER("dated", { chargebackLostAt: LOST_AT }),
        ORDER("amount-only", { chargebackLostMinor: 250 }),
        ORDER("ids-only", { chargebackLossIds: ["d-1"] }),
        ORDER("empty-ids", { chargebackLossIds: [] }),
      ],
    });

    // Each arm answers the same question a different way, so the population is their union and
    // a row carrying none of the three is not in it.
    expect(await idsWhere(db, chargebackLossRecordedWhere())).toEqual(["amount-only", "dated", "ids-only"]);
  });

  // Row 1298: the clause that lists a loss row the refund queue would otherwise hide. It is the
  // first builder in this file whose whole point is a key that names a column, so the case asserts
  // the population and not the shape - a where that names nothing selects nothing here too, which
  // is the check the queue's own structural case could not make.
  it("lists the rows that carry a recorded loss, a figure, and no close stamp", async () => {
    const db = prismaDouble({ orders: ORDER_FIELDS }, {
      orders: [
        ORDER("never-stamped"),
        ORDER("no-figure", { chargebackLostAt: LOST_AT }),
        ORDER("amount-only", { chargebackLostMinor: 250 }),
        ORDER("dated-and-figured", { chargebackLostAt: LOST_AT, chargebackLostMinor: 250 }),
        ORDER("closed", {
          chargebackLostAt: LOST_AT,
          chargebackLostMinor: 250,
          chargebackLossClosedAt: LOST_AT,
        }),
      ],
    });

    // The figure is part of the question: a row the route would refuse for recording no loss is
    // not one the close can be reached on, and a row already closed on its loss is done.
    expect(await idsWhere(db, listedAfterLossWhere())).toEqual(["amount-only", "dated-and-figured"]);
  });

  it("stamps the orders of a payment that carry no loss, and re-stamps another dispute's", async () => {
    const closed = { needsReconciliationAt: null, chargebackLostAt: LOST_AT };
    const db = prismaDouble({ orders: ORDER_FIELDS }, {
      orders: [
        ORDER("unstamped"),
        ORDER("open-stamp", { needsReconciliationAt: LOST_AT }),
        ORDER("closed", closed),
        ORDER("other-dispute", { ...closed, chargebackDisputeId: "d-other" }),
        ORDER("same-dispute", { ...closed, chargebackDisputeId: "d-mine" }),
        ORDER("soft-deleted", { isDeleted: true }),
        ORDER("other-payment", { paymentIntentId: "pi_2" }),
      ],
    });

    // Without an id, a row that already carries a loss is left alone: that is what stops a
    // redelivery re-stamping a closed order.
    expect(await idsWhere(db, chargebackLossStampWhere("pi_1"))).toEqual(["unstamped"]);
    // With one, the loss record answers for itself: a second dispute on the same payment is
    // stamped, and a redelivery of the dispute already recorded matches nothing.
    expect(await idsWhere(db, chargebackLossStampWhere("pi_1", "d-mine"))).toEqual(["other-dispute", "unstamped"]);
  });

  it("clears a win on the rows that name no dispute, and leaves another dispute's loss alone", async () => {
    const stamped = {
      needsReconciliationAt: LOST_AT,
      reconciliationKind: "dispute",
      reconciliationReason: DISPUTE_RECONCILIATION_REASON,
    };
    const db = prismaDouble({ orders: ORDER_FIELDS }, {
      orders: [
        ORDER("no-id", stamped),
        ORDER("null-id", { ...stamped, chargebackDisputeId: null }),
        ORDER("mine", { ...stamped, chargebackDisputeId: "d-mine" }),
        ORDER("other", { ...stamped, chargebackDisputeId: "d-other" }),
        ORDER("unstamped"),
        ORDER("other-payment", { ...stamped, paymentIntentId: "pi_2" }),
      ],
    });

    // A row stamped before the field existed carries no id and a win is the only event that can
    // ever take its stamp off, so it is cleared; another dispute's row is not.
    expect(await idsWhere(db, chargebackWinClearWhere("pi_1", "d-mine"))).toEqual(["mine", "no-id", "null-id"]);
    // An empty id cannot widen the clear to every stamped row of the payment: the arm that names
    // the dispute is dropped, and what is left is the two absence arms.
    expect(await idsWhere(db, chargebackWinClearWhere("pi_1", ""))).toEqual(["no-id", "null-id"]);
  });
});

const LEDGER_FIELDS = modelFields("ledger_entries");
const idsFrom = async (db: any, model: string, where: any): Promise<string[]> =>
  (await db.client[model].findMany({ where })).map((row: any) => row.id).sort();

// The seller-ledger repair pass re-derives money from four populations, and none of the five
// clauses it selects them with had a case. They are the ones where an absent column and a null
// one are different rows on purpose: the earning arms must reach a row whose refundStatus was
// never written, and the direction arm must not report one whose direction was never written.
describe("the seller-ledger repair selections, on the rows they turn on", () => {
  const NOW = new Date("2026-12-20T12:00:00Z");
  const HOURS = 60 * 60 * 1000;
  const DAYS = 24 * HOURS;
  const ORDER = (id: string, extra: Record<string, any> = {}) => ({
    id,
    isDeleted: false,
    updatedAt: new Date(NOW.getTime() - 2 * HOURS),
    ...extra,
  });

  it("reads a remitted order the pass has not touched for one interval, and no other", async () => {
    const remitted = new Date(NOW.getTime() - 2 * HOURS);
    const db = prismaDouble({ orders: ORDER_FIELDS }, {
      orders: [
        ORDER("remitted-old", { cashRemittedAt: remitted }),
        ORDER("remitted-just-now", { cashRemittedAt: remitted, updatedAt: new Date(NOW.getTime() - 5 * 60 * 1000) }),
        ORDER("never-remitted"),
        // A stored null is not a remittance: `isSet: true` alone would match this row and credit
        // the seller for money nobody recorded as collected.
        ORDER("cleared-remittance", { cashRemittedAt: null }),
        ORDER("deleted", { cashRemittedAt: remitted, isDeleted: true }),
      ],
    });

    // The settle window is the point: an order touched inside it may be sitting between the
    // writer's two writes, and a sweep that arrives there reports a repair it did not make.
    // The row whose remittance was stored as an explicit null is in the fixture and out of the
    // population: `{ isSet: true }` alone would match it, which is the shape that credits a seller
    // for money nobody recorded as collected.
    expect(await idsWhere(db, sellerLedgerCashEarningWhere(NOW))).toEqual(["remitted-old"]);
  });

  it("credits a delivered card order in the window, and keeps a reserved refund out of it", async () => {
    const delivered = new Date(NOW.getTime() - 5 * DAYS);
    const card = (id: string, extra: Record<string, any> = {}) =>
      ORDER(id, {
        status: "Paid",
        deliveryStatus: "Delivered",
        fundsHeldBy: "platform",
        deliveredAt: delivered,
        ...extra,
      });
    const db = prismaDouble({ orders: ORDER_FIELDS }, {
      orders: [
        card("clean"),
        card("reserved-refund", { refundStatus: "pending" }),
        // The row this whole guard exists for: checkout writes the order without refundStatus,
        // and a clause built only from the negation misses it.
        card("absent-status"),
        card("delivered-too-long-ago", { deliveredAt: new Date(NOW.getTime() - 40 * DAYS) }),
        card("touched-recently", { updatedAt: new Date(NOW.getTime() - 5 * 60 * 1000) }),
        card("destination-charge", { fundsHeldBy: null }),
        card("not-delivered", { deliveryStatus: "Shipped" }),
        // The card arm's own `isDeleted: false`, which the cash arm beside it already pins: a
        // soft-deleted order is not credited, and without this row the clause could be dropped
        // from the card arm with every case still green.
        card("soft-deleted", { isDeleted: true }),
      ],
    });

    expect(await idsWhere(db, sellerLedgerCardEarningWhere(NOW))).toEqual(["absent-status", "clean"]);
  });

  it("reports the cash order the sweep is holding, and not one it is still reminding", async () => {
    const stranded = {
      paymentMethod: "Cash on Delivery",
      status: "Pending",
      deliveryStatus: "Delivered",
      deliveredAt: new Date(NOW.getTime() - 10 * DAYS),
      deliveryConfirmReminderSentAt: new Date(NOW.getTime() - 6 * DAYS),
    };
    // Absence is a missing key, not a key holding undefined: the double reads presence from the
    // row's keys, and a fixture that seeds undefined is asserting the helper rather than Mongo.
    const notReminded = { ...stranded };
    delete (notReminded as Record<string, any>).deliveryConfirmReminderSentAt;
    const db = prismaDouble({ orders: ORDER_FIELDS }, {
      orders: [
        ORDER("stranded", stranded),
        ORDER("not-reminded", notReminded),
        // An explicit null is what `isSet: true` alone would wrongly read as reminded.
        ORDER("explicit-null-reminder", { ...stranded, deliveryConfirmReminderSentAt: null }),
        ORDER("disputed", { ...stranded, deliveryDisputedAt: new Date(NOW.getTime() - 3 * DAYS) }),
        ORDER("cash-recorded", { ...stranded, cashRemittedAt: new Date(NOW.getTime() - 3 * DAYS) }),
        ORDER("delivered-yesterday", { ...stranded, deliveredAt: new Date(NOW.getTime() - 1 * DAYS) }),
        ORDER("card-order", { ...stranded, paymentMethod: "Card" }),
      ],
    });

    expect(await idsWhere(db, sellerLedgerStrandedCashWhere(NOW))).toEqual(["stranded"]);
  });

  it("reads the chargeback debits that name an order, and leaves the withdrawal rows alone", async () => {
    const db = prismaDouble({ ledger_entries: LEDGER_FIELDS }, {
      ledger_entries: [
        { id: "debit-with-order", entryType: SELLER_ENTRY.chargeback, direction: LEDGER_DIRECTION.debit, orderId: "o1" },
        { id: "credit", entryType: SELLER_ENTRY.chargeback, direction: LEDGER_DIRECTION.credit, orderId: "o1" },
        { id: "no-order", entryType: SELLER_ENTRY.chargeback, direction: LEDGER_DIRECTION.debit, orderId: null },
        { id: "other-type", entryType: SELLER_ENTRY.earning, direction: LEDGER_DIRECTION.debit, orderId: "o1" },
      ],
    });

    // A row with no orderId hands `null` to orders.findUnique, which throws once per row per
    // pass - the arm keeps those out and the pass counts them separately.
    expect(await idsFrom(db, "ledger_entries", sellerLedgerChargebackDebitWhere())).toEqual(["debit-with-order"]);
  });

  it("reports a direction that is neither credit nor debit, and not a row written before the column", async () => {
    const db = prismaDouble({ ledger_entries: LEDGER_FIELDS }, {
      ledger_entries: [
        { id: "credit", direction: LEDGER_DIRECTION.credit },
        { id: "debit", direction: LEDGER_DIRECTION.debit },
        { id: "unknown", direction: "sideways" },
        { id: "absent" },
      ],
    });

    // The absence is deliberate here rather than the bug: rows written before the column existed
    // carry no direction, the balance already reads them as a credit, and this arm must not
    // report them. That is why it has no unset() arm - so the case has to hold the two apart.
    expect(await idsFrom(db, "ledger_entries", sellerLedgerUnknownDirectionWhere())).toEqual(["unknown"]);
  });
});

const WITHDRAWAL_FIELDS = modelFields("withdrawal_requests");

// The selections behind the sale figures and the two doors that decide whether money moves: a
// cancel, and an edit to the destination a payout is going to. Each is a population question, so
// each case asserts rows rather than a clause.
describe("the sale and withdrawal selections, on the rows they turn on", () => {
  const ORDER = (id: string, extra: Record<string, any> = {}) => ({ id, ...extra });

  it("counts a paid order that is not deleted, and counts the same rows in memory", async () => {
    const db = prismaDouble({ orders: ORDER_FIELDS }, {
      orders: [
        ORDER("paid", { status: "Paid", isDeleted: false }),
        ORDER("paid-deleted", { status: "Paid", isDeleted: true }),
        // A row written before the column existed: `isDeleted: false` cannot match it, which is
        // the measurement packages/libs/mongo/unset.ts records for a required Boolean.
        ORDER("paid-absent-flag", { status: "Paid" }),
        ORDER("pending", { status: "Pending", isDeleted: false }),
      ],
    });

    expect(await idsWhere(db, saleOrderWhere())).toEqual(["paid"]);
    // The exception is at the call site, not in a second spelling of the predicate.
    expect(await idsWhere(db, saleOrderWhere({ includeDeleted: true }))).toEqual([
      "paid",
      "paid-absent-flag",
      "paid-deleted",
    ]);
    // The in-memory twin answers for the same population: the row the filter cannot see is not a
    // sale to it either, so a count and a money figure built from the same rows agree.
    expect(countsAsSale({ status: "Paid", isDeleted: false })).toBe(true);
    expect(countsAsSale({ status: "Paid", isDeleted: true })).toBe(false);
    expect(countsAsSale({ status: "Paid" })).toBe(false);
    expect(countsAsSale({ status: "Pending", isDeleted: false })).toBe(false);
  });

  it("asks the same question of the money figures as of the counts", async () => {
    const db = prismaDouble({ orders: ORDER_FIELDS }, {
      orders: [
        ORDER("paid", { status: "Paid", isDeleted: false }),
        ORDER("paid-deleted", { status: "Paid", isDeleted: true }),
        ORDER("refunded-but-paid", { status: "Paid", isDeleted: false, refundStatus: "refunded" }),
      ],
    });

    // Two names on purpose, so a money question can move without moving a count. Today they are
    // the same filter, and this is the case that would red if one of them changed alone.
    expect(netSaleOrderWhere()).toEqual(saleOrderWhere());
    expect(await idsWhere(db, netSaleOrderWhere())).toEqual(["paid", "refunded-but-paid"]);
    expect(await idsWhere(db, netSaleOrderWhere({ includeDeleted: true }))).toEqual([
      "paid",
      "paid-deleted",
      "refunded-but-paid",
    ]);
  });

  it("lets a cancel through on a refund that produced no money, and not on one that may have", async () => {
    const db = prismaDouble({ orders: ORDER_FIELDS }, {
      orders: [
        ORDER("absent"),
        ORDER("null", { refundStatus: null }),
        ORDER("failed", { refundStatus: "failed" }),
        ORDER("refunded", { refundStatus: "refunded" }),
        ORDER("pending", { refundStatus: "pending" }),
        ORDER("manual", { refundStatus: "manual" }),
        ORDER("unverified", { refundStatus: "unverified" }),
      ],
    });

    // `failed` is the state the door and the write disagreed about; an unclassified state is left
    // out on purpose, so it refuses here exactly as the predicate refuses it.
    expect(await idsWhere(db, refundStateAllowsCancelWhere())).toEqual(["absent", "failed", "null"]);
  });

  it("freezes a destination on every withdrawal that is not finished, classified or not", async () => {
    const db = prismaDouble({ withdrawal_requests: WITHDRAWAL_FIELDS }, {
      withdrawal_requests: [
        { id: "pending", methodId: "m1", status: "pending" },
        { id: "approved", methodId: "m1", status: "approved" },
        { id: "unclassified", methodId: "m1", status: "reversed" },
        { id: "paid", methodId: "m1", status: "paid" },
        { id: "declined", methodId: "m1", status: "declined" },
        { id: "cancelled", methodId: "m1", status: "cancelled" },
        { id: "failed", methodId: "m1", status: "failed" },
        { id: "other-method", methodId: "m2", status: "pending" },
      ],
    });

    // The unclassified row is the point: reading only the two states that mean "open" to a person
    // left exactly the rows this freeze exists to protect outside the query.
    expect(await idsFrom(db, "withdrawal_requests", unfinishedWithdrawalsWhere("m1"))).toEqual([
      "approved",
      "pending",
      "unclassified",
    ]);
  });
});

// The three selections the dispute-stamp sweep and its repair pass run on. Each is a population
// the sweep acts on, so the cases assert rows: a refund waiting for a person, a stamped order, and
// the row a win leaves behind when it dies between pulling an id and recomputing the figure.
describe("the dispute-stamp selections, on the rows they turn on", () => {
  const ORDER = (id: string, extra: Record<string, any> = {}) => ({
    id,
    isDeleted: false,
    paymentIntentId: "pi_1",
    ...extra,
  });
  const LOST_AT = new Date("2026-12-01T00:00:00Z");

  it("stamps a refund waiting for a person that carries neither a stamp nor a loss", async () => {
    const db = prismaDouble({ orders: ORDER_FIELDS }, {
      orders: [
        ORDER("manual", { refundStatus: "manual" }),
        ORDER("manual-pending", { refundStatus: "manual_pending" }),
        ORDER("pending", { refundStatus: "pending" }),
        ORDER("unverified", { refundStatus: "unverified" }),
        // Already stamped, already lost, or not a refund in the path: none of these is this
        // sweep's to stamp, and each is one of the arms that says so.
        ORDER("stamped", { refundStatus: "manual", needsReconciliationAt: LOST_AT }),
        ORDER("lost", { refundStatus: "manual", chargebackLostAt: LOST_AT }),
        ORDER("refunded", { refundStatus: "refunded" }),
        ORDER("no-intent", { refundStatus: "manual", paymentIntentId: null }),
        ORDER("deleted", { refundStatus: "manual", isDeleted: true }),
      ],
    });

    expect(await idsWhere(db, disputeStampSweepWhere())).toEqual([
      "manual",
      "manual-pending",
      "pending",
      "unverified",
    ]);
  });

  it("repairs a stamped order that names at least one dispute, and no other", async () => {
    const db = prismaDouble({ orders: ORDER_FIELDS }, {
      orders: [
        ORDER("names-one", { chargebackLossIds: ["d-1"], needsReconciliationAt: LOST_AT }),
        // A list filter on an absent field matches neither isEmpty: true nor false, which is the
        // measurement the clause's comment records; the empty list is the other half.
        ORDER("names-none", { chargebackLossIds: [], needsReconciliationAt: LOST_AT }),
        ORDER("no-list", { needsReconciliationAt: LOST_AT }),
        ORDER("not-stamped", { chargebackLossIds: ["d-1"] }),
        ORDER("stamped-null", { chargebackLossIds: ["d-1"], needsReconciliationAt: null }),
      ],
    });

    expect(await idsWhere(db, chargebackLossRepairWhere())).toEqual(["names-one"]);
  });

  it("finds the orphan figure a win leaves, and leaves a legacy loss that names its dispute", async () => {
    const db = prismaDouble({ orders: ORDER_FIELDS }, {
      orders: [
        ORDER("orphan", { chargebackLostAt: LOST_AT, chargebackLossIds: [], chargebackDisputeId: null }),
        ORDER("orphan-absent-id", { chargebackLostAt: LOST_AT, chargebackLossIds: [] }),
        // A legacy loss is a figure, no id list and the dispute in the scalar column: the same
        // shape otherwise, and its loss must stand rather than be repaired as an orphan.
        ORDER("legacy", { chargebackLostAt: LOST_AT, chargebackLossIds: [], chargebackDisputeId: "d-legacy" }),
        ORDER("named", { chargebackLostAt: LOST_AT, chargebackLossIds: ["d-1"] }),
        ORDER("no-figure", { chargebackLossIds: [], chargebackDisputeId: null }),
      ],
    });

    expect(await idsWhere(db, chargebackLossOrphanFigureWhere())).toEqual(["orphan", "orphan-absent-id"]);
  });
});

// The seller payments list and the total beside it are built from one clause, and the whole point
// of that clause is that it cannot be widened: the comment above it says a filter that reaches a
// pending order turns a record into a promise. So the case asserts the rows, under every filter
// the route accepts, rather than the shape of the clause.
describe("the seller payments selection, on the rows it turns on", () => {
  const ORDER = (id: string, extra: Record<string, any> = {}) => ({
    id,
    shopId: "s1",
    isDeleted: false,
    status: "Paid",
    deliveryStatus: "Delivered",
    createdAt: new Date("2026-12-10T12:00:00Z"),
    // The search filter asks the buyer's name through the relation, so every row carries one: a
    // row with no related row is a filter the double refuses to answer rather than answer wrong.
    user: { name: "Someone Else" },
    ...extra,
  });
  const rows = () => [
    ORDER("paid-delivered"),
    ORDER("paid-shipped", { deliveryStatus: "Shipped" }),
    ORDER("paid-old", { createdAt: new Date("2026-11-01T12:00:00Z") }),
    ORDER("paid-deleted", { isDeleted: true }),
    ORDER("pending", { status: "Pending" }),
    ORDER("other-shop", { shopId: "s2" }),
    ORDER("paid-named", { user: { name: "Nour Hassan" } }),
  ];
  const selected = async (query: Record<string, any>) => {
    const built = buildSellerPaymentsWhere(query, "s1");
    if ("error" in built) throw new Error(`unexpected error: ${built.error}`);
    return idsWhere(prismaDouble({ orders: ORDER_FIELDS }, { orders: rows() }), built.where);
  };

  it("keeps a pending order, a deleted one and another shop out however the filters are set", async () => {
    for (const query of [
      {},
      { deliveryStatus: "Shipped" },
      { dateFrom: "2026-12-01", dateTo: "2026-12-31" },
      { search: "paid" },
      { search: "Nour" },
    ]) {
      const found = await selected(query);
      expect({ query, leaks: found.filter((id) => ["pending", "paid-deleted", "other-shop"].includes(id)) }).toEqual({
        query,
        leaks: [],
      });
    }
  });

  it("narrows on delivery status and on the date range, and never widens", async () => {
    expect(await selected({})).toEqual(["paid-delivered", "paid-named", "paid-old", "paid-shipped"]);
    expect(await selected({ deliveryStatus: "Shipped" })).toEqual(["paid-shipped"]);
    expect(await selected({ dateFrom: "2026-12-01" })).toEqual(["paid-delivered", "paid-named", "paid-shipped"]);
    expect(await selected({ dateTo: "2026-12-05" })).toEqual(["paid-old"]);
  });

  it("searches an order id and a buyer's name, and refuses a filter it cannot apply", async () => {
    // The id arm matches a hex ObjectId, whole or by a prefix of at least the minimum length, and
    // the name arm goes through the relation - so the fixture carries both shapes.
    const searchRows = [
      ORDER("65f1c2a4b3d4e5f60718293b", { user: { name: "Nour Hassan" } }),
      ORDER("65f1c2a4ffffffffffffffff", { user: { name: "Other Buyer" } }),
      ORDER("paid-other", { user: { name: "Nour Hassan" } }),
    ];
    const found = async (query: Record<string, any>) => {
      const built = buildSellerPaymentsWhere(query, "s1");
      if ("error" in built) throw new Error(`unexpected error: ${built.error}`);
      return idsWhere(prismaDouble({ orders: ORDER_FIELDS }, { orders: searchRows }), built.where);
    };

    expect(await found({ search: "65f1c2a4" })).toEqual([
      "65f1c2a4b3d4e5f60718293b",
      "65f1c2a4ffffffffffffffff",
    ]);
    expect(await found({ search: "Nour" })).toEqual(["65f1c2a4b3d4e5f60718293b", "paid-other"]);

    // A delivery status the enum does not carry is an error rather than a filter silently dropped:
    // a dropped filter widens the list and the total together.
    const unknown = buildSellerPaymentsWhere({ deliveryStatus: "teleported" }, "s1");
    expect("error" in unknown && unknown.error).toContain("Unknown deliveryStatus");
    expect(buildSellerPaymentsWhere({ dateFrom: "not-a-date" }, "s1")).toEqual({ error: "Invalid dateFrom value" });
    expect(buildSellerPaymentsWhere({ dateTo: "not-a-date" }, "s1")).toEqual({ error: "Invalid dateTo value" });
  });
});

const PRODUCT_FIELDS = modelFields("products");
const HELP_REQUEST_FIELDS = modelFields("help_requests");

// Four more selections: the ratings window, the buyable-product gate, the two help-request sweeps,
// and the business-day range a day's figures are counted over. Same shape as the rest of this file -
// rows, not clause shapes - because each of these decides which records a screen or a sweep acts on.
describe("the ratings, product and help-request selections, on the rows they turn on", () => {
  const NOW = new Date("2026-12-20T12:00:00Z");
  const DAYS = 24 * 60 * 60 * 1000;

  it("rates an order that was not paid, refunded, or disputed since the window opened", async () => {
    const since = new Date(NOW.getTime() - 7 * DAYS);
    const recent = new Date(NOW.getTime() - 1 * DAYS);
    const db = prismaDouble({ orders: ORDER_FIELDS }, {
      orders: [
        { id: "unpaid", status: "Pending", updatedAt: recent },
        { id: "refunded", status: "Paid", refundStatus: "refunded", updatedAt: recent },
        { id: "disputed", status: "Paid", deliveryDisputedAt: recent, updatedAt: recent },
        { id: "clean", status: "Paid", updatedAt: recent },
        // The window is the sweep's: a row that has not moved since it opened is not this run's.
        { id: "stale", status: "Pending", updatedAt: new Date(NOW.getTime() - 30 * DAYS) },
      ],
    });

    // `deliveryDisputedAt` is asked as a not-null rather than an unset: absent means never
    // disputed, which is a standing order rather than a lost one.
    expect(await idsWhere(db, ratingsWhere(since))).toEqual(["disputed", "refunded", "unpaid"]);
  });

  it("offers a product that is active, in stock and not deleted", async () => {
    const db = prismaDouble({ products: PRODUCT_FIELDS }, {
      products: [
        { id: "buyable", status: "Active", stock: 3, isDeleted: false },
        { id: "out-of-stock", status: "Active", stock: 0, isDeleted: false },
        { id: "draft", status: "Draft", stock: 3, isDeleted: false },
        { id: "deleted", status: "Active", stock: 3, isDeleted: true },
      ],
    });

    // A built clause rather than a function: the module exports the where itself.
    expect(await idsFrom(db, "products", buyableProductWhere)).toEqual(["buyable"]);
  });

  it("reaches a help request nobody was told about, and not one already answered", async () => {
    const at = (minutesAgo: number) => new Date(NOW.getTime() - minutesAgo * 60 * 1000);
    const db = prismaDouble({ help_requests: HELP_REQUEST_FIELDS }, {
      help_requests: [
        { id: "failed-send", createdAt: at(30) },
        { id: "just-created", createdAt: at(1) },
        { id: "told", createdAt: at(30), sellerNotifiedAt: at(20) },
        { id: "abandoned", createdAt: at(30), sellerNotifyAbandonedAt: at(20) },
        { id: "case-open", createdAt: at(30), caseOpenedAt: at(20) },
        { id: "past-the-window", createdAt: new Date(NOW.getTime() - HELP_NOTIFY_WINDOW_MS - DAYS) },
      ],
    });

    expect(await idsFrom(db, "help_requests", unnotifiedHelpRequestWhere(NOW))).toEqual(["failed-send"]);
  });

  it("claims a request only while its lease is free, and takes the same window as the read", async () => {
    const at = (minutesAgo: number) => new Date(NOW.getTime() - minutesAgo * 60 * 1000);
    const db = prismaDouble({ help_requests: HELP_REQUEST_FIELDS }, {
      help_requests: [
        { id: "r1", createdAt: at(30) },
        { id: "r1-leased", createdAt: at(30), sellerNotifyLeaseUntil: new Date(NOW.getTime() + 60 * 1000) },
        { id: "r1-lease-expired", createdAt: at(30), sellerNotifyLeaseUntil: at(1) },
        { id: "r1-told", createdAt: at(30), sellerNotifiedAt: at(20) },
      ],
    });

    // The lease is the claim's own condition: a live one belongs to another sweep, an expired one is
    // a sweep that died, and the two must answer differently or the seller is told twice.
    expect(await idsFrom(db, "help_requests", claimableHelpRequestWhere("r1", NOW))).toEqual(["r1"]);
    expect(await idsFrom(db, "help_requests", claimableHelpRequestWhere("r1-leased", NOW))).toEqual([]);
    expect(await idsFrom(db, "help_requests", claimableHelpRequestWhere("r1-lease-expired", NOW))).toEqual([
      "r1-lease-expired",
    ]);
    expect(await idsFrom(db, "help_requests", claimableHelpRequestWhere("r1-told", NOW))).toEqual([]);
    // The retry floor is the read's: a request whose first attempt may still be running is not a
    // failed one.
    expect(await idsFrom(db, "help_requests", claimableHelpRequestWhere("r1", new Date(NOW.getTime() + HELP_NOTIFY_RETRY_AFTER_MS + 60 * 1000)))).toEqual(["r1"]);
  });

  it("counts a business day as a closed range, not as a moment", () => {
    const range = businessDayWhere(NOW);

    // Both ends are present and the end is after the start: a figure counted over `{ gte }` alone
    // runs into the next day, and one counted over a single timestamp counts nothing.
    expect(range.gte).toBeInstanceOf(Date);
    expect(range.lte).toBeInstanceOf(Date);
    expect(range.lte.getTime()).toBeGreaterThan(range.gte.getTime());
    expect(range.gte.getTime()).toBeLessThanOrEqual(NOW.getTime());
    expect(range.lte.getTime()).toBeGreaterThanOrEqual(NOW.getTime());
  });
});

// Four selections that the row-level instrument cannot answer, each pinned the only way left and
// each saying so. A `toEqual` on a where reads exactly like coverage, so every case below states
// what it proves and what it does not in the same words the commit body uses.
describe("the relation and count selections, pinned as clauses", () => {
  const NOW = new Date("2026-12-20T12:00:00Z");

  it("scopes the top-seller strip to these shops, live and public - as a clause", () => {
    // A clause assertion, and it is the only shape available: the where filters through the
    // `sellers` relation and the Prisma double refuses a relation filter rather than answering it,
    // so a row-level case here would assert the double. This proves the where's shape at this
    // commit - the ids, the not-deleted clause, the public-seller clause, and nothing else. It
    // does not prove the relation filter is valid against a real client, nor that it selects the
    // shops it means to.
    const where = topShopWhere(["s1", "s2"]);

    expect(where.id).toEqual({ in: ["s1", "s2"] });
    expect(where.AND).toHaveLength(2);
    expect(where.AND[0]).toEqual(notDeletedOptional);
    expect(where.AND[1]).toEqual(publicSellerClause());
  });

  it("asks for a shop whose seller is verified and live - as a clause", () => {
    // Same limit: one relation filter, pinned by shape. It proves the clause is the seller
    // condition and that no second condition has been added beside it; it does not prove the
    // condition is valid or that it selects what it means to.
    const where = verifiedSellerWhere();

    expect(Object.keys(where)).toEqual(["sellers"]);
    expect(where.sellers).toEqual({ is: { ...liveVerifiedSellerIs } });
  });

  it("selects a shop past its deletion date whose seller is not already deleted - as a clause", () => {
    // Same limit again. The `sellers` arm is the one that matters: `notDeletedRequired` is the
    // required-column form, and a rewrite to `{ isDeleted: false }` would stop matching a seller
    // row written before the column existed - which is a shape this pins and a population it does
    // not.
    const where = shopsToProcessWhere(NOW);

    expect(where.deletedAt).toEqual({ not: null, lte: NOW });
    expect(where.sellers).toEqual(notDeletedRequired);
  });

  it("counts the cases a predicate accepts, out of the rows the client returns", async () => {
    // Not a clause: it takes a client and a predicate and counts. The fake client is the
    // instrument - it answers the pipeline the read asks for, so this proves the count comes from
    // the rows the client returned and that the predicate is what decides which of them count. It
    // does not prove anything about what the real collection returns.
    const aggregateRaw = jest.fn(async () => [
      { _id: { $oid: "c1" }, status: "open" },
      { _id: { $oid: "c2" }, status: "decided" },
      { _id: { $oid: "c3" }, status: "open" },
    ]);
    const client = { order_cases: { aggregateRaw } };

    expect(await countOrderCasesWhere(client as any, "o1", (row) => row.status === "open")).toBe(2);
    // The read is the shared one, both id forms and newest first, so the count cannot come from a
    // different match than every other reader of these rows.
    expect(aggregateRaw).toHaveBeenCalledWith({
      pipeline: [{ $match: { orderId: orderIdEitherType("o1") } }, { $sort: { _id: -1 } }],
    });
    // And the predicate is doing the work: the same rows with a predicate nothing accepts is zero.
    expect(await countOrderCasesWhere(client as any, "o1", () => false)).toBe(0);
  });
});

describe("the clause that holds an optional column to the value a read saw", () => {
  it("asks for the value when the read saw one, and for either absent shape when it did not", () => {
    // A write whose figure was computed from a read refuses a row that moved between the two. On an
    // optional column the "no value" case has two stored forms, and a bare `{ field: null }` matches
    // only one of them - so a read that saw nothing has to accept both, and nothing else: a column
    // being written for the first time is not the row moving.
    expect(sameOptionalValueAsRead("refundStatus", "refunded")).toEqual({ refundStatus: "refunded" });
    expect(sameOptionalValueAsRead("refundStatus", null)).toEqual(unset("refundStatus"));
    expect(sameOptionalValueAsRead("refundStatus", undefined)).toEqual(unset("refundStatus"));
    // The pair a caller must not write: a value pin that also accepts absence would let the column
    // be cleared under a write that computed a figure from it.
    expect(sameOptionalValueAsRead("refundStatus", "refunded")).not.toEqual(unset("refundStatus"));
  });
});

describe("the clause the shipping guard, the reversal and the confirmation mail refuse on", () => {
  it("asks for the order's disputes that are not a win, and nothing else", () => {
    // `state` is the provider's own word for a dispute - open, won, lost, closed_other - and
    // `not: "won"` is the whole claim: a won dispute hands the money back, and every other state is one
    // the bank is still owed an answer on or has already answered against the shop. The clause is
    // asserted here as well as through the three routes because this is the builder a new `*Where`
    // shipping without a case would otherwise leave the registry blind to.
    expect(liveDisputeWhere("order-1")).toEqual({ orderId: "order-1", state: { not: "won" } });
  });
});
