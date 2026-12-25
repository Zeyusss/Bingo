// The coupon branch of the refund path, which the wiring specs mock out: what
// the money does, what the buyer is told, and the use the session held going
// back. Deleting the template from that branch has to make this go red.
import { transactionView } from "../helpers/interactive-transaction-fixture";

jest.mock("stripe", () => class StripeMock {}, { virtual: true });
jest.mock("@packages/libs/prisma", () => ({
  __esModule: true,
  default: {
    // Versionless on purpose: this suite's row read answers `null`, so the writer computes 1 on
    // every append and a climbing store would answer a number the read never reached. The close now
    // appends twice - the event and the settled movement - and a store that climbs past a read that
    // does not is what the writer refuses as a duplicate seq.
    $runCommandRaw: require("../helpers/raw-command").versionlessRawCommandDouble(),
    order_events: {
        // The writer reads the log's highest seq before it appends (a row whose version
        // is behind its log heals rather than reusing a number); an empty log answers 0.
        findMany: jest.fn().mockResolvedValue([]), findUnique: jest.fn().mockResolvedValue(null), create: jest.fn(async (args: any) => args?.data ?? {}) },
    $transaction: jest.fn(),
    orders: { findUnique: jest.fn().mockResolvedValue(null), findMany: jest.fn(), updateMany: jest.fn() },
    products: { findUnique: jest.fn(), updateMany: jest.fn() },
    coupon_claims: { findUnique: jest.fn(), deleteMany: jest.fn() },
    coupon_user_usage: { updateMany: jest.fn() },
    stock_reservations: {
      count: jest.fn().mockResolvedValue(0),
      findUnique: jest.fn().mockResolvedValue(null),
      findFirst: jest.fn().mockResolvedValue(null),
      findMany: jest.fn().mockResolvedValue([]),
      create: jest.fn(),
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
    },
    users: { findUnique: jest.fn(), findFirst: jest.fn() },
    notifications: { create: jest.fn() },
    // The redelivery path reads this before it touches the provider: a row here
    // owns the session's money.
    refund_obligations: {
      findUnique: jest.fn().mockResolvedValue(null),
      upsert: jest.fn().mockResolvedValue({ id: "ob1" }),
    },
  },
}));
jest.mock("@packages/mail", () => ({ sendEmail: jest.fn() }));
jest.mock("@packages/libs/logs/structured-logger", () => ({
  createLogger: () => ({ info: jest.fn(), warning: jest.fn(), error: jest.fn(), debug: jest.fn() }),
}));
const processRefund = jest.fn();
jest.mock("../../apps/order-service/src/utils/processRefund", () => ({
  processRefund: (...a: any[]) => processRefund(...a),
}));

import prisma from "@packages/libs/prisma";
// recordOrderEvent moves the projection and appends the event in one transaction.
(prisma as any).$transaction.mockImplementation(async (fn: any) => fn(transactionView(prisma)));
import { sendEmail } from "@packages/mail";
import { refundLineFor } from "@packages/utils/refund-copy";
import { handlePaidOrderCannotComplete } from "../../apps/order-service/src/controllers/order/shared";
const { resetRawCommandDoubles } = require("../helpers/raw-command");


const db = prisma as any;
const mail = sendEmail as any;

beforeEach(() => {
  resetRawCommandDoubles();
  jest.clearAllMocks();
  db.orders.findMany.mockResolvedValue([
    { id: "o1", total: 90, status: "pending_payment", paymentMethod: "Credit Card", items: [{ productId: "p1", quantity: 1 }] },
  ]);
  db.orders.updateMany.mockResolvedValue({ count: 1 });
  db.products.findUnique.mockResolvedValue({ title: "Blue kettle" });
  db.products.updateMany.mockResolvedValue({ count: 1 });
  db.users.findUnique.mockResolvedValue({ name: "Zeyad", email: "z@example.com" });
  db.coupon_claims.findUnique.mockResolvedValue({ couponId: "d1", userId: "user-1" });
  db.coupon_claims.deleteMany.mockResolvedValue({ count: 1 });
  db.coupon_user_usage.updateMany.mockResolvedValue({ count: 1 });
  processRefund.mockResolvedValue({ refunded: true, message: "refunded" });
});

const details = {
  reason: "coupon-unavailable" as const,
  couponCode: "SAVE10",
  sessionId: "session-1",
  paymentReference: "pi_1",
  userId: "user-1",
};

it("refunds under the coupon's own key, tells the buyer why, and gives the use back", async () => {
  await handlePaidOrderCannotComplete(details);

  // Its own idempotency key: a session that failed for both reasons cannot
  // settle on the wrong one.
  expect(processRefund).toHaveBeenCalledWith(
    // A real order id, so a refund that reached Stripe is attributable to this order; the promise's
    // key is still the coupon's own, so a session that failed for both reasons cannot settle on the
    // wrong one.
    expect.objectContaining({ id: "o1", total: 0 }),
    expect.objectContaining({ idempotencyKey: "pending-request:coupon-unavailable-session-1:pi_1:whole-intent:0" }),
  );

  // The coupon copy, not the sold-out copy.
  expect(mail).toHaveBeenCalledWith(
    "z@example.com",
    "Your Bingo order was cancelled and refunded",
    "order-coupon-unavailable-refund",
    expect.objectContaining({
      coupon: "SAVE10",
      amount: "90.00",
      name: "Zeyad",
      orderIds: ["o1"],
      refunded: true,
      refundLine: "Refunded to your card",
      // The sentence the email prints. Without this, deleting the field from the
      // caller leaves every spec green while the template renders an empty string
      // and the buyer's email loses the promise entirely: a guard that cannot fail
      // closed is decoration. Pinned here because this is the production caller.
      refundSentence: refundLineFor("refunded", "card", { moneyBack: true }),
    }),
  );
  expect(db.notifications.create).toHaveBeenCalledWith({
    data: expect.objectContaining({
      message: expect.stringContaining("The discount code on your order could no longer be applied"),
    }),
  });

  // There is no product to name on this path, so nothing is looked up.
  expect(db.products.findUnique).not.toHaveBeenCalled();

  // The session ended without a sale, so the use its checkout held goes back.
  expect(db.coupon_claims.deleteMany).toHaveBeenCalledWith({
    where: { sessionId: "session-1" },
  });
});

it("carries a pending answer to the coupon email as pending, not as a failure", async () => {
  // The coupon branch is a second caller of the same email, so a fix that only
  // reads the out-of-stock call site leaves this buyer with the false sentence.
  processRefund.mockResolvedValue({
    refunded: false,
    pending: true,
    message: "Stripe accepted the refund and it is still pending; it has not settled yet.",
  });

  await handlePaidOrderCannotComplete(details);

  expect(mail).toHaveBeenCalledWith(
    "z@example.com",
    expect.any(String),
    "order-coupon-unavailable-refund",
    expect.objectContaining({ refunded: false, refundPending: true, refundLine: "Being processed" }),
  );
  expect(db.orders.updateMany.mock.calls[0][0].data.refundStatus).toBe("pending");
});

it("carries a hand refund to the coupon email as manual", async () => {
  processRefund.mockResolvedValue({
    refunded: false,
    pending: false,
    manual: true,
    message: "Paymob refund not yet implemented — process manually.",
  });

  await handlePaidOrderCannotComplete(details);

  expect(mail).toHaveBeenCalledWith(
    "z@example.com",
    expect.any(String),
    "order-coupon-unavailable-refund",
    expect.objectContaining({ refunded: false, refundManual: true }),
  );
});
