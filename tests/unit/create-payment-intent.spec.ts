// Card payments: the checks that run before a payment intent is created.
jest.mock("stripe", () => {
  return class StripeMock {
    webhooks = { constructEvent: jest.fn() };
    accounts = {
      retrieve: jest.fn(async () => ({
        id: "acct_mock",
        charges_enabled: true,
        payouts_enabled: true,
      })),
    };
    paymentIntents = {
      create: jest.fn().mockResolvedValue({ id: "pi_1", client_secret: "secret_123" }),
      retrieve: jest.fn(),
      update: jest.fn(),
      cancel: jest.fn().mockResolvedValue({ id: "pi_1", status: "canceled" }),
    };
    constructor() {
      // the controller builds one client at import time; keep it for assertions
      (globalThis as any).__stripe = this;
    }
  };
}, { virtual: true });
// The real error classes, so a test can build a genuine Stripe refusal and the
// controller's predicate has something true to recognise. The client stays mocked.
const realStripeErrors = jest.requireActual("stripe").errors;
(jest.requireMock("stripe") as any).errors = realStripeErrors;


jest.mock("../../apps/order-service/src/utils/resolve-cart-pricing", () => {
  const actual = jest.requireActual(
    "../../apps/order-service/src/utils/resolve-cart-pricing",
  );
  return {
    ...actual,
    revalidateSessionTotal: jest.fn().mockResolvedValue(undefined),
  };
});

jest.mock("@packages/libs/redis", () => ({
  __esModule: true,
  default: { get: jest.fn(), del: jest.fn(), set: jest.fn(), expire: jest.fn() },
}));

jest.mock("@packages/libs/prisma", () => ({
  __esModule: true,
  default: {
    orders: {
      // Both types the owner column holds: the reads under test ask the raw pipeline for
      // the string-keyed ids before they build the typed where.
      aggregateRaw: jest.fn(async () => []),
      findMany: jest.fn(),
      findUnique: jest.fn(),
      update: jest.fn(),
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      // How many orders of this session can still be paid for. Default: one, so
      // the closed-checkout guard is not what the other cases are testing.
      count: jest.fn().mockResolvedValue(1),
      findFirst: jest.fn().mockResolvedValue({ id: "order-1" }),
    },
    products: {
      findUnique: jest.fn(),
      findMany: jest.fn(),
      update: jest.fn(),
    },
    cart_items: { findMany: jest.fn().mockResolvedValue([]), delete: jest.fn(), update: jest.fn(), deleteMany: jest.fn() },
    productAnalytics: { upsert: jest.fn() },
    userAnalytics: {
      findUnique: jest.fn(),
      create: jest.fn(),
      update: jest.fn(),
    },
    shops: { findMany: jest.fn() },
    // The commission rate is a stored setting now; a database with no row
    // charges the default, which is what every other case here expects.
    site_config: { findFirst: jest.fn(async () => null) },
    notifications: { create: jest.fn() },
    users: { findFirst: jest.fn() },
  },
}));

jest.mock("@packages/mail", () => ({
  sendEmail: jest.fn().mockResolvedValue(undefined),
}));

// The methods the service logger actually has: `warning`, not `warn`. A mock
// that invented `warn` let a call to a method that does not exist pass the
// suite while it threw on the one path that reached it.
jest.mock("@packages/libs/logs/structured-logger", () => ({
  createLogger: () => ({
    info: jest.fn(),
    warning: jest.fn(),
    error: jest.fn(),
    debug: jest.fn(),
  }),
}));

import redis from "@packages/libs/redis";
import prisma from "@packages/libs/prisma";
import { isStripeResourceMissing } from "../../apps/order-service/src/controllers/order/payment";
import { createPaymentIntent, verifyingPaymentSession } from "../../apps/order-service/src/controllers/order";
import { MONEY_REFUSALS } from "@packages/utils/money-refusal-copy";
import { logger } from "../../apps/order-service/src/controllers/order/shared";
import { revalidateSessionTotal, PriceChangedError, PersonalizationRequiredAtConfirmError } from "../../apps/order-service/src/utils/resolve-cart-pricing";
import { RESERVATION_MINUTES } from "../../apps/order-service/src/utils/stock-reservation";
import { PLATFORM_FEE_RATE, platformFeeMinorUnits } from "@packages/utils/platform-fee";
import { orderMoneyOf } from "@packages/utils/order-money";

const mockedRedis = redis as any;
const db = prisma as any;

const session = {
  userId: "user-1",
  sellers: [{ stripeAccountId: "acct_1" }],
  totalAmount: 200,
};

const makeRes = () => {
  const res: any = {};
  res.status = jest.fn().mockReturnValue(res);
  res.json = jest.fn().mockReturnValue(res);
  res.send = jest.fn().mockReturnValue(res);
  return res;
};

const call = async (body: any, user: any = { id: "user-1" }) => {
  const res = makeRes();
  const next = jest.fn();
  await createPaymentIntent({ body, user } as any, res, next);
  return { res, next };
};

const validBody = {
  amount: 200,
  sellerStripeAccountId: "acct_1",
  sessionId: "session-1",
};

beforeEach(() => {
  jest.clearAllMocks();
  mockedRedis.get.mockResolvedValue(JSON.stringify(session));
  // EXPIRE answers 1 for a key it renewed. A key that is gone answers 0 instead
  // of throwing, which is what one of the cases below is about.
  mockedRedis.expire.mockResolvedValue(1);
  // clearAllMocks keeps implementations, so the defaults are re-stated here:
  // one live order, and an order to send the buyer to.
  db.orders.count.mockResolvedValue(1);
  // No Paid row by default: the closed-checkout branch asks for one explicitly.
  db.orders.findFirst.mockImplementation(async (args: any) =>
    args?.where?.status === "Paid" ? null : { id: "order-1", status: "pending_payment" },
  );
});

describe("createPaymentIntent", () => {
  // Row 3403: the second card door. The intent is the request that asks the provider for the money,
  // so a deployment whose card half is off refuses it before the session is read - no intent exists,
  // nothing was charged, and the checkout page shows the sentence in its card-unavailable box.
  it("refuses to mint a card intent when the deploy says card is off", async () => {
    process.env.CARD_PAYMENT_ENABLED = "false";
    try {
      const { res, next } = await call(validBody);

      expect(res.status).toHaveBeenCalledWith(403);
      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({ message: "Card payment is not available." }),
      );
      expect(mockedRedis.get).not.toHaveBeenCalled();
      expect((globalThis as any).__stripe.paymentIntents.create).not.toHaveBeenCalled();
      expect(next).not.toHaveBeenCalled();
    } finally {
      delete process.env.CARD_PAYMENT_ENABLED;
    }
  });

  // The two refusals a buyer can meet before any money moves, in the words they are sent
  // with. "Session ID is required." and "Forbidden" were the route's own names for its own
  // objects: a buyer whose tab lost the checkout, and a buyer signed into the wrong account,
  // were each told nothing they could act on.
  it("asks for the checkout in the buyer's terms when the request carries none", async () => {
    const { res } = await call({ ...validBody, sessionId: undefined });

    expect(res.status).toHaveBeenCalledWith(400);
    expect(res.json).toHaveBeenCalledWith(
      expect.objectContaining({ message: "We could not tell which checkout this was, so nothing was charged and no order was placed. Go back to your cart and start the checkout again." }),
    );
    expect(mockedRedis.get).not.toHaveBeenCalled();
  });

  it("sends a buyer whose checkout belongs to another account to the right account", async () => {
    mockedRedis.get.mockResolvedValue(JSON.stringify({ ...session, userId: "someone-else" }));
    const { res } = await call(validBody, { id: "user-1" });

    expect(res.status).toHaveBeenCalledWith(403);
    expect(res.json).toHaveBeenCalledWith(
      expect.objectContaining({ message: "This checkout was started from a different account, so it cannot be used here. Nothing was charged from this page. Sign in with the account you started it with." }),
    );
  });

  // A session can outlive its orders: the cancellation closes them, the session
  // lives on for its window, and a reload mints an intent for a checkout with
  // nothing left to pay for. The buyer pays it and the money arrives as an admin
  // notification instead of an order.
  it("refuses a session whose orders are all closed", async () => {
    db.orders.count.mockResolvedValue(0);

    const { res } = await call(validBody);

    expect(res.status).toHaveBeenCalledWith(409);
    expect(res.json).toHaveBeenCalledWith({
      status: "error",
      message: "This checkout has closed. Please start again from your cart.",
      code: "checkout_closed",
    });
    expect((globalThis as any).__stripe.paymentIntents.create).not.toHaveBeenCalled();
  });

  // The succeeded handler completes abandoned orders too, so a sweep-abandoned
  // order can still be paid for and must not be refused here.
  it("still lets a checkout with an abandoned order be paid", async () => {
    db.orders.count.mockResolvedValue(1);

    const { res } = await call(validBody);

    expect(res.status).not.toHaveBeenCalledWith(409);
    expect(res.send).toHaveBeenCalledWith({ clientSecret: "secret_123" });
    expect(db.orders.count).toHaveBeenCalledWith({
      where: {
        sessionId: "session-1",
        status: { in: ["pending_payment", "abandoned"] },
        isDeleted: false,
      },
    });
  });

  // A succeeded intent means the buyer has paid; the order may still read
  // pending_payment only because the webhook has not landed. Minting a payable
  // replacement here lets them pay twice on a page that just told them it
  // worked, and the live-orders guard cannot catch it - the order is still
  // pending_payment.
  it("never replaces a succeeded intent, and sends the buyer to the order", async () => {
    mockedRedis.get.mockResolvedValue(
      JSON.stringify({ ...session, paymentIntentId: "pi_paid" }),
    );
    (globalThis as any).__stripe.paymentIntents.retrieve.mockResolvedValue({
      id: "pi_paid",
      status: "succeeded",
    });

    const { res } = await call(validBody);

    expect((globalThis as any).__stripe.paymentIntents.create).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(409);
    expect(res.json).toHaveBeenCalledWith({
      status: "error",
      message: "The payment for this order has already gone through.",
      code: "payment_already_succeeded",
      details: { orderId: "order-1" },
    });
  });

  // A payment in flight has the same shape as a succeeded one: the money is on
  // its way, so a second intent would be a second charge.
  it("never replaces an intent that is still processing", async () => {
    mockedRedis.get.mockResolvedValue(
      JSON.stringify({ ...session, paymentIntentId: "pi_inflight" }),
    );
    (globalThis as any).__stripe.paymentIntents.retrieve.mockResolvedValue({
      id: "pi_inflight",
      status: "processing",
    });

    const { res } = await call(validBody);

    expect((globalThis as any).__stripe.paymentIntents.create).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(409);
    expect(res.json).toHaveBeenCalledWith({
      status: "error",
      message: "This payment is still being processed. Check your order in a moment.",
      code: "payment_processing",
      // The buyer whose card is still settling is the one who wants to tap
      // through, so the order id rides along like the already-paid refusal.
      details: { orderId: "order-1" },
    });
  });

  // A session can hold more than one order: the cart is split per shop and every
  // order is created in one transaction, so two of them can share a createdAt.
  // "Newest" has no tiebreak there, and it can land on the sibling that is still
  // pending - which is not the order the money went to.
  it("opens the order the payment completed, not the newest sibling", async () => {
    mockedRedis.get.mockResolvedValue(
      JSON.stringify({ ...session, paymentIntentId: "pi_paid" }),
    );
    (globalThis as any).__stripe.paymentIntents.retrieve.mockResolvedValue({
      id: "pi_paid",
      status: "succeeded",
    });
    db.orders.findFirst.mockImplementation(async (args: any) =>
      args?.where?.status === "Paid"
        ? { id: "order-paid" }
        : { id: "order-pending-newest", status: "pending_payment" },
    );

    const { res } = await call(validBody);

    expect(res.json).toHaveBeenCalledWith({
      status: "error",
      message: "The payment for this order has already gone through.",
      code: "payment_already_succeeded",
      details: { orderId: "order-paid" },
    });
  });

  // A split-shop checkout marks every one of its orders Paid from the same
  // intent, so "the Paid row" is not one row. Without an ordering the read
  // returns whichever the server feels like, and the buyer is sent to a
  // different order on two reads of the same checkout.
  it("opens the same Paid order every time when a split checkout paid more than one", async () => {
    mockedRedis.get.mockResolvedValue(
      JSON.stringify({ ...session, paymentIntentId: "pi_paid" }),
    );
    (globalThis as any).__stripe.paymentIntents.retrieve.mockResolvedValue({
      id: "pi_paid",
      status: "succeeded",
    });
    // An unordered read comes back as the second row; the ordered one as the first.
    type OrderQuery = { where?: { status?: string }; orderBy?: unknown };
    db.orders.findFirst.mockImplementation(async (args: OrderQuery) =>
      args?.where?.status !== "Paid"
        ? { id: "order-pending", status: "pending_payment" }
        : args?.orderBy
          ? { id: "order-paid-first" }
          : { id: "order-paid-second" },
    );

    const { res } = await call(validBody);

    expect(res.json).toHaveBeenCalledWith(
      expect.objectContaining({ details: { orderId: "order-paid-first" } }),
    );
    const paidRead = db.orders.findFirst.mock.calls.find(
      ([args]: [OrderQuery]) => args?.where?.status === "Paid",
    );
    expect(paidRead?.[0]?.orderBy).toEqual([
      { createdAt: "asc" },
      { id: "asc" },
    ]);
  });

  // The webhook has not landed yet, so nothing reads Paid. The buyer is still
  // owed a destination, and it has to be the same one on every read rather than
  // whichever row happens to come back first.
  it("opens the session's first order when none of them reads Paid yet", async () => {
    mockedRedis.get.mockResolvedValue(
      JSON.stringify({ ...session, paymentIntentId: "pi_inflight" }),
    );
    (globalThis as any).__stripe.paymentIntents.retrieve.mockResolvedValue({
      id: "pi_inflight",
      status: "processing",
    });
    db.orders.findFirst.mockImplementation(async (args: any) => {
      if (args?.where?.status === "Paid") return null;
      // What a "newest first" read would have opened, versus the first order.
      return args?.orderBy?.[0]?.createdAt === "asc"
        ? { id: "order-first" }
        : { id: "order-newest", status: "pending_payment" };
    });

    const { res } = await call(validBody);

    expect(res.json).toHaveBeenCalledWith({
      status: "error",
      message: "This payment is still being processed. Check your order in a moment.",
      code: "payment_processing",
      details: { orderId: "order-first" },
    });
  });

  // The live-order check is a read-then-act: the session write lands after the
  // Stripe call, so a cancellation can close the orders in between. A minted
  // intent nobody can pay for has to be taken back out of circulation.
  it("cancels an intent it minted after the orders closed underneath it", async () => {
    db.orders.count.mockResolvedValueOnce(1).mockResolvedValueOnce(0);

    const { res } = await call(validBody);

    expect((globalThis as any).__stripe.paymentIntents.cancel).toHaveBeenCalledWith("pi_1");
    expect(res.status).toHaveBeenCalledWith(409);
    expect(res.json).toHaveBeenCalledWith({
      status: "error",
      message: "This checkout has closed. Please start again from your cart.",
      code: "checkout_closed",
    });
    // The dead intent is not written onto the session as the one to charge.
    expect(mockedRedis.set).not.toHaveBeenCalled();
  });

  // The common ordering: the webhook already completed the order, so nothing is
  // left to pay for and the cart was cleared when it completed. Sending this
  // buyer to "start again from your cart" is a dead end; their order is where
  // they belong.
  it("sends a buyer whose order already completed to the order, not the cart", async () => {
    db.orders.count.mockResolvedValue(0);
    db.orders.findFirst.mockResolvedValue({ id: "order-paid", status: "Paid" });

    const { res } = await call(validBody);

    expect(res.status).toHaveBeenCalledWith(409);
    expect(res.json).toHaveBeenCalledWith({
      status: "error",
      message: "The payment for this order has already gone through.",
      code: "payment_already_succeeded",
      details: { orderId: "order-paid" },
    });
  });

  // The create response is status-checked too: a lost session write makes the
  // key replay a replacement, and Stripe can hand back an intent that has
  // already been paid.
  it("does not hand out a payment form for an intent that create returned as paid", async () => {
    (globalThis as any).__stripe.paymentIntents.create.mockResolvedValueOnce({
      id: "pi_replayed",
      status: "succeeded",
      client_secret: "secret_replayed",
    });

    const { res } = await call(validBody);

    expect(res.send).not.toHaveBeenCalledWith({ clientSecret: "secret_replayed" });
    expect(res.status).toHaveBeenCalledWith(409);
    expect(res.json).toHaveBeenCalledWith({
      status: "error",
      message: "The payment for this order has already gone through.",
      code: "payment_already_succeeded",
      details: { orderId: "order-1" },
    });
  });

  // A hold that could not be slid forward is a hold the sweep will release, and
  // money taken on it has to be given back later. The buyer is refused instead
  // of being handed a payment form for an order that is already on its way out.
  it("refuses to start a payment when the checkout window cannot be extended", async () => {
    db.orders.updateMany.mockRejectedValueOnce(new Error("mongo is down"));

    const { res, next } = await call(validBody);

    expect(next).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(503);
    expect(res.json).toHaveBeenCalledWith({
      status: "error",
      message:
        "We could not hold this checkout open, so nothing has been charged. Please try again in a moment.",
      code: "checkout_not_held",
    });
    expect((globalThis as any).__stripe.paymentIntents.create).not.toHaveBeenCalled();
  });

  it("refuses to start a payment when the window's Redis hold cannot be extended", async () => {
    mockedRedis.expire.mockRejectedValueOnce(new Error("redis is down"));

    const { res } = await call(validBody);

    expect(res.status).toHaveBeenCalledWith(503);
    expect((globalThis as any).__stripe.paymentIntents.create).not.toHaveBeenCalled();
  });

  // The where is the session and pending_payment, so an order a webhook or an
  // earlier sweep took out of pending_payment answers zero while Redis still
  // holds the session. The TTL is extended by then, so a handler that ignored
  // the count would hand out a form for an order the sweep will abandon while
  // the buyer is paying, and the money would have to be given back. The count is
  // the only evidence the hold moved, so a zero has to be the refusal.
  it("refuses to start a payment when the order's hold was not moved", async () => {
    db.orders.updateMany.mockResolvedValueOnce({ count: 0 });
    db.orders.findFirst.mockResolvedValue(null);

    const { res } = await call(validBody);

    expect(res.status).toHaveBeenCalledWith(404);
    expect(res.json).toHaveBeenCalledWith({
      status: "error",
      message:
        "This checkout is no longer open, so nothing has been charged. Please start again from your cart.",
      code: "checkout_session_gone",
    });
    expect((globalThis as any).__stripe.paymentIntents.create).not.toHaveBeenCalled();
  });

  // The verify route's own refusal when the call carries no checkout at all. It is the one
  // sentence in the module that no case asserted at its site: the module's own case compares the
  // module to itself, so without this the sentence could drift and the suite would stay green.
  it("says which checkout it could not identify, and promises nothing it cannot confirm", async () => {
    const res = makeRes();
    const next = jest.fn();

    await verifyingPaymentSession({ query: {}, user: { id: "user-1" } } as any, res, next);

    expect(next).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(400);
    expect(res.json).toHaveBeenCalledWith({
      status: "error",
      message: MONEY_REFUSALS.checkoutNotIdentifiedOnVerify,
    });
  });

  // The same zero on the verify call: the page asks whether its window is still
  // open, and the answer is no. Handing the session back as 200 is the page
  // being told the window moved when the database hold did not, which is the
  // false statement about money the failure states exist to prevent.
  it("does not hand a payment form back when the order's hold was not moved", async () => {
    db.orders.updateMany.mockResolvedValueOnce({ count: 0 });
    db.orders.findFirst.mockResolvedValue(null);
    const res = makeRes();
    const next = jest.fn();

    await verifyingPaymentSession(
      { query: { sessionId: "session-1" }, user: { id: "user-1" } } as any,
      res,
      next,
    );

    expect(next).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(404);
    expect(res.json).toHaveBeenCalledWith(
      expect.objectContaining({ code: "checkout_session_gone" }),
    );
    expect(res.json).not.toHaveBeenCalledWith(
      expect.objectContaining({ success: true }),
    );
  });

  // The other side of the same read: a hold that did move is handed back with
  // the expiry the sweep will read, so the guard above cannot be satisfied by
  // refusing every checkout.
  it("hands the session back when the hold moved, with the expiry on the order", async () => {
    db.orders.updateMany.mockResolvedValueOnce({ count: 1 });
    const res = makeRes();
    const next = jest.fn();

    await verifyingPaymentSession(
      { query: { sessionId: "session-1" }, user: { id: "user-1" } } as any,
      res,
      next,
    );

    expect(next).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(200);
    expect(res.json).toHaveBeenCalledWith({ success: true, session });
    const write = db.orders.updateMany.mock.calls.at(-1)[0];
    expect(write.where).toEqual({ sessionId: "session-1", status: "pending_payment" });
    expect(write.data.checkoutExpiresAt).toBeInstanceOf(Date);
    expect(write.data.checkoutExpiresAt.getTime()).toBeGreaterThan(Date.now());
  });

  // EXPIRE answers 0, not an error, for a key that is already gone: the session
  // expired or was evicted between the read at the top and this call. There is
  // no hold left to slide and nothing left to pay for, so this is terminal: the
  // buyer is told to start again, and the page must not offer a retry that can
  // only end in "Payment Failed".
  it("refuses a payment for a session that is already gone, as a start-again", async () => {
    mockedRedis.expire.mockResolvedValueOnce(0);
    // Nothing of this session exists any more, so there is no order to open.
    db.orders.findFirst.mockResolvedValue(null);

    const { res } = await call(validBody);

    expect(res.status).toHaveBeenCalledWith(404);
    expect(res.json).toHaveBeenCalledWith({
      status: "error",
      message:
        "This checkout is no longer open, so nothing has been charged. Please start again from your cart.",
      code: "checkout_session_gone",
    });
    expect((globalThis as any).__stripe.paymentIntents.create).not.toHaveBeenCalled();
  });

  // Starting a payment on a session that is gone is the same question: if an
  // order of it exists, that order is where the buyer belongs. Nothing is
  // minted, and the page routes on the code to the order rather than printing
  // "nothing has been charged" over a cart that still holds their items.
  it("opens the order that exists instead of refusing a payment for a gone session", async () => {
    mockedRedis.get.mockResolvedValueOnce(null);

    const { res } = await call(validBody);

    expect((globalThis as any).__stripe.paymentIntents.create).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(409);
    expect(res.json).toHaveBeenCalledWith({
      status: "error",
      message: "This checkout is closed. Your order is here - open it to see its status.",
      code: "checkout_closed_with_order",
      details: { orderId: "order-1" },
    });
  });

  // The same for the verify call: a session that has vanished gets the same
  // answer, not a thrown error the page would render as a failed payment.
  it("answers the verify call the same way when the session has vanished", async () => {
    mockedRedis.expire.mockResolvedValueOnce(0);
    db.orders.findFirst.mockResolvedValue(null);
    const res = makeRes();
    const next = jest.fn();

    await verifyingPaymentSession(
      { query: { sessionId: "session-1" }, user: { id: "user-1" } } as any,
      res,
      next,
    );

    expect(next).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(404);
    expect(res.json).toHaveBeenCalledWith(
      expect.objectContaining({ code: "checkout_session_gone" }),
    );
  });

  // A session that belongs to someone else is refused before any order is
  // read. The 403 has always been one condition in the handler; this pins the
  // behaviour across the dead-code removal (a separate `!userId` branch that
  // could not fire), so the shape of the refusal is covered even
  // though the removal itself cannot change it.
  it("refuses a session that belongs to another buyer", async () => {
    mockedRedis.get.mockResolvedValueOnce(
      JSON.stringify({ ...session, userId: "someone-else" }),
    );
    const res = makeRes();
    const next = jest.fn();

    await verifyingPaymentSession(
      { query: { sessionId: "session-1" }, user: { id: "user-1" } } as any,
      res,
      next,
    );

    expect(next).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(403);
    expect(res.json).toHaveBeenCalledWith(
      expect.objectContaining({ message: "This checkout was started from a different account, so it cannot be used here. Nothing was charged from this page. Sign in with the account you started it with." }),
    );
    expect(db.orders.findFirst).not.toHaveBeenCalled();
    expect(db.orders.findMany).not.toHaveBeenCalled();
  });

  // The session's TTL is minutes and the tab outlives it. A buyer comes back
  // from the card form to a verify call that finds no session left, while the
  // money has already gone through and their order exists. The gone-session
  // answer tells them nothing was charged and sends them to a cart that was
  // emptied when the order was placed: false twice, and no way forward. The
  // session's Paid order is the answer, so the page can open it.
  it("sends a buyer whose paid session has expired to the order, not to a start-again", async () => {
    mockedRedis.get.mockResolvedValueOnce(null);
    // The session is gone, so the Paid row is all that is left of the checkout.
    db.orders.findFirst.mockImplementation(async (args: any) =>
      args?.where?.status === "Paid" ? { id: "order-paid" } : null,
    );
    const res = makeRes();
    const next = jest.fn();

    await verifyingPaymentSession(
      { query: { sessionId: "session-1" }, user: { id: "user-1" } } as any,
      res,
      next,
    );

    expect(next).not.toHaveBeenCalled();
    expect(res.json).not.toHaveBeenCalledWith(
      expect.objectContaining({ code: "checkout_session_gone" }),
    );
    expect(res.status).toHaveBeenCalledWith(409);
    expect(res.json).toHaveBeenCalledWith({
      status: "error",
      message: "The payment for this order has already gone through.",
      code: "payment_already_succeeded",
      details: { orderId: "order-paid" },
    });
  });

  // The third state: whether the buyer paid is a read that can fail. A database
  // error must not be dressed up as "nothing has been charged" - that is a
  // statement about money this code cannot make when it could not look. The
  // handler's catch turns it into a 5xx, which the page treats as retryable
  // rather than as a refusal.
  it("does not claim nothing was charged when the paid lookup itself fails", async () => {
    mockedRedis.get.mockResolvedValueOnce(null);
    db.orders.findFirst.mockImplementationOnce(async () => {
      throw new Error("mongo is down");
    });
    const res = makeRes();
    const next = jest.fn();

    await verifyingPaymentSession(
      { query: { sessionId: "session-1" }, user: { id: "user-1" } } as any,
      res,
      next,
    );

    expect(next).toHaveBeenCalled();
    expect(res.json).not.toHaveBeenCalled();
  });

  // The narrower window: the session can expire between the intent succeeding
  // and the webhook landing. The order is there, still pending_payment, the
  // money is taken, and the cart is still full because it is emptied at
  // completion - so "start again from your cart" invites a second charge. Any
  // order of the session is the one to open, Paid or not.
  it("opens the order that exists when the session expired before its webhook landed", async () => {
    mockedRedis.get.mockResolvedValueOnce(null);
    db.orders.findFirst.mockImplementation(async (args: any) =>
      args?.where?.status === "Paid" ? null : { id: "order-pending" },
    );
    const res = makeRes();
    const next = jest.fn();

    await verifyingPaymentSession(
      { query: { sessionId: "session-1" }, user: { id: "user-1" } } as any,
      res,
      next,
    );

    expect(next).not.toHaveBeenCalled();
    expect(res.json).not.toHaveBeenCalledWith(
      expect.objectContaining({ code: "checkout_session_gone" }),
    );
    expect(res.status).toHaveBeenCalledWith(409);
    expect(res.json).toHaveBeenCalledWith({
      status: "error",
      // Its own code, and a sentence true of an order nobody paid for. The
      // probe that found this used exactly this shape: a real unpaid row, not
      // a null lookup.
      code: "checkout_closed_with_order",
      message: "This checkout is closed. Your order is here - open it to see its status.",
      details: { orderId: "order-pending" },
    });
  });

  // The answer is scoped to the caller. The cash-on-delivery handler reaches
  // sendSessionGone before its ownership check, so an unscoped lookup let a
  // buyer presenting someone else's session id learn whether it was paid and
  // get the order id back. The order page's own check stopped them opening it,
  // but the answer itself was not theirs. A foreign session now answers exactly
  // like an unknown one.
  it("answers another buyer's session id the same way as an unknown one", async () => {
    mockedRedis.get.mockResolvedValueOnce(null);
    // The only order on this session belongs to user-2. The fake answers the
    // way the database would: it returns that row unless the filter names a
    // different user, so an unscoped read returns it and the case fails for the
    // right reason rather than only on the shape assertion.
    // The owner filter rides inside `AND` now, because the read names both types the column can
    // hold, so the fake reads it from there. It still answers the way the database would: a filter
    // that names a different buyer matches nothing, and one that names nobody widens the read.
    db.orders.findFirst.mockImplementation(async (args: any) => {
      const arms = (args?.where?.AND ?? []).map((arm: any) => arm.userId ?? arm.OR?.[0]?.userId);
      const owner = args?.where?.userId ?? arms.find(Boolean);
      return owner && owner !== "user-2" ? null : { id: "other-buyer-order" };
    });
    const res = makeRes();
    const next = jest.fn();

    await verifyingPaymentSession(
      { query: { sessionId: "session-1" }, user: { id: "user-1" } } as any,
      res,
      next,
    );

    expect(next).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(404);
    expect(res.json).toHaveBeenCalledWith({
      status: "error",
      message:
        "This checkout is no longer open, so nothing has been charged. Please start again from your cart.",
      code: "checkout_session_gone",
    });
    // And the read that answered it was the caller's, not the session's alone.
    expect(db.orders.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          sessionId: "session-1",
          AND: [{ userId: "user-1" }],
        }),
      }),
    );
  });

  // A request with no user id must not reach the lookups at all. An empty
  // string in the filter is a Malformed ObjectID, and dropping the field would
  // widen the read to every buyer's orders, so this answers the generic 404
  // without asking the database anything.
  it("answers a request with no user id as a gone session, without a lookup", async () => {
    mockedRedis.get.mockResolvedValueOnce(null);
    const res = makeRes();
    const next = jest.fn();

    await verifyingPaymentSession(
      { query: { sessionId: "session-1" }, user: undefined } as any,
      res,
      next,
    );

    expect(db.orders.findFirst).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(404);
    expect(res.json).toHaveBeenCalledWith({
      status: "error",
      message:
        "This checkout is no longer open, so nothing has been charged. Please start again from your cart.",
      code: "checkout_session_gone",
    });
  });

  // The control: a session with no paid order is still a start-again, and the
  // paid lookup must not turn every expired checkout into an order page.
  it("still answers an unpaid expired session as a start-again", async () => {
    mockedRedis.get.mockResolvedValueOnce(null);
    db.orders.findFirst.mockResolvedValue(null);
    const res = makeRes();
    const next = jest.fn();

    await verifyingPaymentSession(
      { query: { sessionId: "session-1" }, user: { id: "user-1" } } as any,
      res,
      next,
    );

    expect(next).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(404);
    expect(res.json).toHaveBeenCalledWith({
      status: "error",
      message:
        "This checkout is no longer open, so nothing has been charged. Please start again from your cart.",
      code: "checkout_session_gone",
    });
  });

  // The verify call is what puts a payment form on screen, so a session whose
  // hold could not be extended must not get one there either.
  it("does not show a payment form for a window that could not be held", async () => {
    db.orders.updateMany.mockRejectedValueOnce(new Error("mongo is down"));
    const res = makeRes();
    const next = jest.fn();

    await verifyingPaymentSession(
      { query: { sessionId: "session-1" }, user: { id: "user-1" } } as any,
      res,
      next,
    );

    expect(next).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(503);
    expect(res.json).toHaveBeenCalledWith(
      expect.objectContaining({ code: "checkout_not_held" }),
    );
  });

  // The route used to hand over whatever was in Redis and leave every shape
  // check to the page. The page threw on a session with no sellers or no total,
  // a throw carries no response data, and the buyer was told their payment had
  // failed - for a payment that was never attempted and a provider never called.
  // A stored session the page cannot render is answered as a gone session.
  it("answers a stored session it cannot render as a gone session", async () => {
    mockedRedis.get.mockResolvedValueOnce(
      JSON.stringify({ userId: "user-1", sellers: [], totalAmount: 200 }),
    );
    db.orders.findFirst.mockResolvedValue(null);
    const res = makeRes();
    const next = jest.fn();

    await verifyingPaymentSession(
      { query: { sessionId: "session-1" }, user: { id: "user-1" } } as any,
      res,
      next,
    );

    expect(next).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(404);
    expect(res.json).toHaveBeenCalledWith(
      expect.objectContaining({ code: "checkout_session_gone" }),
    );
  });

  it("answers a stored session with no total as a gone session", async () => {
    mockedRedis.get.mockResolvedValueOnce(
      JSON.stringify({ userId: "user-1", sellers: [{ stripeAccountId: "acct_1" }] }),
    );
    db.orders.findFirst.mockResolvedValue(null);
    const res = makeRes();
    const next = jest.fn();

    await verifyingPaymentSession(
      { query: { sessionId: "session-1" }, user: { id: "user-1" } } as any,
      res,
      next,
    );

    expect(next).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(404);
    expect(res.json).toHaveBeenCalledWith(
      expect.objectContaining({ code: "checkout_session_gone" }),
    );
  });

  // The per-user pointer is renewed after the session's own TTL, and it used to
  // share one try with the database write below it. A pointer that threw then
  // aborted the slide after the session's TTL had already been extended: the
  // Redis session outlived checkoutExpiresAt, which is the clock the sweep reads,
  // so the sweep would abandon an order the buyer could still pay for. The
  // pointer is an index, not the hold, so its failure costs nothing.
  it("moves the order's hold even when the checkout pointer cannot be renewed", async () => {
    mockedRedis.expire
      .mockResolvedValueOnce(1)
      .mockRejectedValueOnce(new Error("redis is down"));

    const { res } = await call(validBody);

    expect(db.orders.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { sessionId: "session-1", status: "pending_payment" },
      }),
    );
    expect(res.status).not.toHaveBeenCalledWith(503);
    expect(res.send).toHaveBeenCalledWith({ clientSecret: "secret_123" });
  });

  // The code comes out of the seller's share, because the seller is the one who
  // creates it. So the platform's cut is taken on what the order was worth before
  // the code, and the shop is left exactly the discount short of what the same
  // order would have earned without one.
  it("takes the platform's cut before the coupon, so the shop carries the whole discount", async () => {
    mockedRedis.get.mockResolvedValue(
      JSON.stringify({
        ...session,
        totalAmount: 800,
        coupon: { code: "SAVE20", discountAmount: 200 },
      }),
    );
    db.orders.findMany.mockResolvedValue([
      { id: "order-1", total: 800, discountAmount: 200 },
    ]);

    const { res } = await call({ ...validBody, amount: 800 });

    const create = (globalThis as any).__stripe.paymentIntents.create.mock.calls[0][0];
    expect(create.amount).toBe(80000);
    // 10% of the 1,000 the order was worth, not of the 800 the buyer paid.
    expect(Number(create.metadata.platformFeeMinor)).toBe(10000);
    expect(db.orders.updateMany).toHaveBeenCalledWith({
      where: { id: "order-1", status: "pending_payment" },
      data: { platformFeeRecordedAt: expect.any(Date), platformFeeMinor: 10000, fundsHeldBy: "platform"      },
    });
    const paid = create.amount / 100;
    const fee = Number(create.metadata.platformFeeMinor) / 100;
    const withNoCode = 1000 - platformFeeMinorUnits(1000, PLATFORM_FEE_RATE) / 100;
    // 900 with no code, 700 with it: the whole 200 is the shop's.
    expect(withNoCode - (paid - fee)).toBe(200);
    // The load-bearing numbers are the ones above: the 10000 recorded as the fee,
    // the 100 the platform keeps and the 700 the shop keeps. Those are what the
    // old base got wrong. The block below cannot fail - orderMoneyOf defines the
    // earning as netRevenue minus the fee, so the two shares always add up to the
    // charge - and it is here only to read the ledger's answer beside the
    // intent's, not to prove anything about the split.
    const money = orderMoneyOf({
      total: 800,
      paymentMethod: "card",
      platformFeeMinor: Number(create.metadata.platformFeeMinor),
      // The fields the fold reads, stated: null is what it already priced for them.
      refundedMinor: null,
      refundStatus: null,
      refundSettledMinor: null,
      refundUnattributedAt: null,
    });
    expect(money.platformFee).toBe(100);
    expect(money.sellerEarning).toBe(700);
    expect((money.platformFee as number) + (money.sellerEarning as number)).toBe(paid);
    expect(res.send).toHaveBeenCalledWith({ clientSecret: "secret_123" });
  });

  // A cart can hold two shops and a code reaches one seller's lines only, so a
  // coupon session has one order that carried the code and one that did not. The
  // fee is split on what each shop was worth before the code: weighted on what
  // the buyer paid, the shop that carried the code would be charged less than its
  // own value took, and the other shop would fund part of the discount.
  it("splits a coupon session's fee by what each shop was worth before the code", async () => {
    mockedRedis.get.mockResolvedValue(
      JSON.stringify({
        ...session,
        totalAmount: 800,
        coupon: { code: "SAVE20", discountAmount: 200 },
      }),
    );
    db.orders.findMany.mockResolvedValue([
      { id: "order-coded", total: 400, discountAmount: 200 },
      { id: "order-plain", total: 400, discountAmount: 0 },
    ]);

    await call({ ...validBody, amount: 800 });

    const create = (globalThis as any).__stripe.paymentIntents.create.mock.calls[0][0];
    expect(Number(create.metadata.platformFeeMinor)).toBe(10000);
    // 600 of 1,000 and 400 of 1,000, not 400 and 400.
    expect(db.orders.updateMany).toHaveBeenCalledWith({
      where: { id: "order-coded", status: "pending_payment" },
      data: { platformFeeRecordedAt: expect.any(Date), platformFeeMinor: 6000, fundsHeldBy: "platform"      },
    });
    expect(db.orders.updateMany).toHaveBeenCalledWith({
      where: { id: "order-plain", status: "pending_payment" },
      data: { platformFeeRecordedAt: expect.any(Date), platformFeeMinor: 4000, fundsHeldBy: "platform"      },
    });
  });

  it("never takes a fee larger than the charge, however deep the code", async () => {
    // 1,000 before a 950 code leaves the buyer paying 50, which is this
    // checkout's floor. Ten percent of 1,000 is 100, more than the whole charge,
    // and an application fee cannot exceed the amount it is taken from.
    mockedRedis.get.mockResolvedValue(
      JSON.stringify({
        ...session,
        totalAmount: 50,
        coupon: { code: "DEEP", discountAmount: 950 },
      }),
    );
    db.orders.findMany.mockResolvedValue([
      { id: "order-1", total: 50, discountAmount: 950 },
    ]);

    await call({ ...validBody, amount: 50 });

    const create = (globalThis as any).__stripe.paymentIntents.create.mock.calls[0][0];
    expect(create.amount).toBe(5000);
    expect(Number(create.metadata.platformFeeMinor)).toBe(5000);
    // And the shop earns nothing: ten percent of 1,000 is more than the whole
    // charge, which is a negative entitlement for the shop, and the cap turns it
    // into zero rather than asking the provider for a fee bigger than the charge.
    expect(5000 - Number(create.metadata.platformFeeMinor)).toBe(0);
  });

  // Row 15's ledger half. The fee on the intent is also written onto the order,
  // so income is read from a number, not rebuilt from a rate. These prove the
  // payload handed to Prisma; the spec mocks it.
  it("records on the order the same fee it puts on the intent", async () => {
    // One shop, so the session fee is this order's fee.
    db.orders.findMany.mockResolvedValue([{ id: "order-1", total: 200 }]);
    const { res } = await call(validBody);

    const create = (globalThis as any).__stripe.paymentIntents.create.mock.calls[0][0];
    // The intent no longer carries an application fee: the number it is charged
    // with now travels in metadata, so the order records the same fee the charge
    // was minted with.
    expect(create.application_fee_amount).toBeUndefined();
    expect(create.metadata.platformFeeMinor).toBe("2000");
    expect(db.orders.updateMany).toHaveBeenCalledWith({
      where: { id: "order-1", status: "pending_payment" },
      data: { platformFeeRecordedAt: expect.any(Date), platformFeeMinor: Number(create.metadata.platformFeeMinor), fundsHeldBy: "platform"      },
    });
    expect(res.send).toHaveBeenCalledWith({ clientSecret: "secret_123" });
  });

  // The rate is a stored setting, so the charge has to follow it and the
  // snapshot on the order has to follow the charge.
  it("charges the rate the admin setting holds", async () => {
    db.site_config.findFirst.mockResolvedValueOnce({ platformFeeRate: 0.15 });
    db.orders.findMany.mockResolvedValue([{ id: "order-1", total: 200 }]);

    await call(validBody);

    const create = (globalThis as any).__stripe.paymentIntents.create.mock.calls[0][0];
    // The intent carries no application fee any more; the fee it was minted with
    // travels in metadata, and the order records the same number.
    expect(create.application_fee_amount).toBeUndefined();
    expect(create.metadata.platformFeeMinor).toBe("3000");
    expect(db.orders.updateMany).toHaveBeenCalledWith({
      where: { id: "order-1", status: "pending_payment" },
      data: { platformFeeRecordedAt: expect.any(Date), platformFeeMinor: 3000, fundsHeldBy: "platform"      },
    });
  });

  // Zero is a rate an admin can set. The order then carries a recorded zero, and
  // the marker written with it is what lets the reader tell that apart from a fee
  // that was never written at all.
  it("records a waived commission as a recorded zero, with the marker", async () => {
    db.site_config.findFirst.mockResolvedValueOnce({ platformFeeRate: 0 });
    db.orders.findMany.mockResolvedValue([{ id: "order-1", total: 200 }]);

    await call(validBody);

    const create = (globalThis as any).__stripe.paymentIntents.create.mock.calls[0][0];
    expect(create.metadata.platformFeeMinor).toBe("0");
    expect(db.orders.updateMany).toHaveBeenCalledWith({
      where: { id: "order-1", status: "pending_payment" },
      data: { platformFeeMinor: 0, platformFeeRecordedAt: expect.any(Date), fundsHeldBy: "platform"      },
    });
  });

  // A waived commission is a rate of zero, and every order in the cart has to be
  // told so. Skipping a zero share as if there were nothing to write would leave
  // the row unmarked, which reads as an unknown fee and keeps the shop's whole
  // earning out of its wallet.
  it("writes a waived commission's zero onto every order in the cart", async () => {
    db.site_config.findFirst.mockResolvedValueOnce({ platformFeeRate: 0 });
    mockedRedis.get.mockResolvedValue(JSON.stringify({ ...session, totalAmount: 2000 }));
    db.orders.findMany.mockResolvedValue([
      { id: "order-a", total: 1000 },
      { id: "order-b", total: 1000 },
    ]);

    await call({ ...validBody, amount: 2000 });

    const create = (globalThis as any).__stripe.paymentIntents.create.mock.calls[0][0];
    expect(create.metadata.platformFeeMinor).toBe("0");
    for (const id of ["order-a", "order-b"]) {
      expect(db.orders.updateMany).toHaveBeenCalledWith({
        where: { id, status: "pending_payment" },
        data: { platformFeeRecordedAt: expect.any(Date), platformFeeMinor: 0, fundsHeldBy: "platform"        },
      });
    }
  });

  // The reuse path records the fee the intent was minted with, read from its
  // metadata stamp, not a fee recomputed at the rate in force now. A waived
  // commission minted as "0" therefore stays a recorded zero after the admin
  // raises the rate - and the marker comes with it, because it is written inside
  // recordPlatformFee rather than at the fresh-mint call site.
  it("records the minted zero on a reuse after the rate is raised", async () => {
    db.site_config.findFirst.mockResolvedValueOnce({ platformFeeRate: 0.15 });
    mockedRedis.get.mockResolvedValue(
      JSON.stringify({ ...session, paymentIntentId: "pi_existing" }),
    );
    (globalThis as any).__stripe.paymentIntents.retrieve.mockResolvedValue({
      id: "pi_existing",
      status: "requires_confirmation",
      amount: 20000,
      metadata: { platformFeeMinor: "0" },
      client_secret: "secret_existing",
    });

    db.orders.findMany.mockResolvedValue([{ id: "order-1", total: 200 }]);
    await call(validBody);

    expect(db.orders.updateMany).toHaveBeenCalledWith({
      where: { id: "order-1", status: "pending_payment" },
      data: { platformFeeMinor: 0, platformFeeRecordedAt: expect.any(Date), fundsHeldBy: "platform"      },
    });
  });

  // The session fee is the whole cart's, and an order is one shop's part of it.
  // Writing the session fee onto every order made the column a number about the
  // cart read as a number about the order: two shops of 1,000 each with 200 taken
  // reported 200 of fee on both rows - 400 against 200 charged.
  it("splits the session fee across the shops instead of writing the cart's fee on every row", async () => {
    mockedRedis.get.mockResolvedValue(JSON.stringify({ ...session, totalAmount: 2000 }));
    db.orders.findMany.mockResolvedValue([
      { id: "order-a", total: 1000 },
      { id: "order-b", total: 1000 },
    ]);

    await call({ ...validBody, amount: 2000 });

    const create = (globalThis as any).__stripe.paymentIntents.create.mock.calls[0][0];
    expect(create.metadata.platformFeeMinor).toBe("20000");
    expect(db.orders.updateMany).toHaveBeenCalledWith({
      where: { id: "order-a", status: "pending_payment" },
      data: { platformFeeRecordedAt: expect.any(Date), platformFeeMinor: 10000, fundsHeldBy: "platform"      },
    });
    expect(db.orders.updateMany).toHaveBeenCalledWith({
      where: { id: "order-b", status: "pending_payment" },
      data: { platformFeeRecordedAt: expect.any(Date), platformFeeMinor: 10000, fundsHeldBy: "platform"      },
    });
    // Nothing carries the cart's whole fee.
    expect(db.orders.updateMany).not.toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ fundsHeldBy: "platform", platformFeeMinor: 20000 }) }),
    );
  });

  it("gives a small order its own small share, not the cart's fee", async () => {
    // A 100 EGP order inside a 2,000 EGP cart used to record a 200 fee and a
    // -100 earning. Its share is 5% of the fee taken.
    mockedRedis.get.mockResolvedValue(JSON.stringify({ ...session, totalAmount: 2000 }));
    db.orders.findMany.mockResolvedValue([
      { id: "order-small", total: 100 },
      { id: "order-big", total: 1900 },
    ]);

    await call({ ...validBody, amount: 2000 });

    expect(db.orders.updateMany).toHaveBeenCalledWith({
      where: { id: "order-small", status: "pending_payment" },
      data: { platformFeeRecordedAt: expect.any(Date), platformFeeMinor: 1000, fundsHeldBy: "platform"      },
    });
    expect(db.orders.updateMany).toHaveBeenCalledWith({
      where: { id: "order-big", status: "pending_payment" },
      data: { platformFeeRecordedAt: expect.any(Date), platformFeeMinor: 19000, fundsHeldBy: "platform"      },
    });
    // The shares add up to exactly what the intent charged.
    const shares = db.orders.updateMany.mock.calls
      .map((call: any[]) => call[0]?.data?.platformFeeMinor)
      .filter((value: any) => typeof value === "number");
    expect(shares.reduce((sum: number, value: number) => sum + value, 0)).toBe(20000);
  });

  it("does not fail the checkout when the fee cannot be recorded", async () => {
    // The intent already carries the fee, so the record is not worth a failed
    // payment. Only the fee write fails: the intent stamp (which runs first and
    // is not allowed to fail silently) still succeeds.
    db.orders.updateMany.mockImplementation(async (args: any) => {
      if ("platformFeeMinor" in (args?.data ?? {})) throw new Error("mongo is down");
      return { count: 1 };
    });

    db.orders.findMany.mockResolvedValue([{ id: "order-1", total: 200 }]);
    const logged = jest.spyOn(logger, "error");

    const { res, next } = await call(validBody);

    expect(next).not.toHaveBeenCalled();
    expect(res.send).toHaveBeenCalledWith({ clientSecret: "secret_123" });
    // Recoverable from Stripe only if the log names both rows.
    const said = logged.mock.calls.map((c) => String(c[0])).join("\n");
    expect(said).toContain("order-1");
    expect(said).toContain("pi_");
    expect(said).toContain("session-1");
    logged.mockRestore();
  });

  // A write that failed for a reason a second attempt can fix - a lost
  // connection, a pool timeout, two writers landing on the same row - is tried
  // again inside the same request. The buyer waits a few milliseconds; the
  // order does not sit with an unknown fee, which is the state the repair sweep
  // refuses to touch.
  it("tries the fee write again when the failure is one a second attempt can fix", async () => {
    let attempts = 0;
    db.orders.updateMany.mockImplementation(async (args: any) => {
      if (!("platformFeeMinor" in (args?.data ?? {}))) return { count: 1 };
      attempts += 1;
      if (attempts === 1) {
        throw Object.assign(new Error("WriteConflict"), { code: "P2034" });
      }
      return { count: 1 };
    });
    db.orders.findMany.mockResolvedValue([{ id: "order-1", total: 200 }]);
    const logged = jest.spyOn(logger, "error");

    const { res, next } = await call(validBody);

    expect(next).not.toHaveBeenCalled();
    expect(res.send).toHaveBeenCalledWith({ clientSecret: "secret_123" });
    expect(attempts).toBe(2);
    // The retry succeeded, so nothing was given up on and nothing is logged.
    expect(logged).not.toHaveBeenCalled();
    logged.mockRestore();
  });

  // The other half of the rule: a failure a second attempt would repeat is not
  // retried. The log that names the orders and the intent arrives at once
  // instead of after two pauses that could not have changed the answer.
  it("does not retry a fee write failure a second attempt cannot fix", async () => {
    let attempts = 0;
    db.orders.updateMany.mockImplementation(async (args: any) => {
      if (!("platformFeeMinor" in (args?.data ?? {}))) return { count: 1 };
      attempts += 1;
      throw new Error("Null constraint violation on the field `platformFeeMinor`");
    });
    db.orders.findMany.mockResolvedValue([{ id: "order-1", total: 200 }]);
    const logged = jest.spyOn(logger, "error");

    await call(validBody);

    expect(attempts).toBe(1);
    const said = logged.mock.calls.map((c) => String(c[0])).join("\n");
    expect(said).toContain("after 1 attempt.");
    logged.mockRestore();
  });

  // The retry predicate accepts the driver's numeric write-conflict code as well as the
  // Prisma one, and until this case only the Prisma code was driven. Mongo reports a
  // conflict as 112, so an edit that dropped the numeric arms would leave every case above
  // green while a real conflict stopped being retried - and the fee it left unrecorded is
  // the state feeUnknownForShop refuses to repair.
  it("tries the fee write again when the driver reports the numeric write-conflict code", async () => {
    let attempts = 0;
    db.orders.updateMany.mockImplementation(async (args: any) => {
      if (!("platformFeeMinor" in (args?.data ?? {}))) return { count: 1 };
      attempts += 1;
      if (attempts === 1) {
        // A neutral message on purpose: the code alone has to be what makes this
        // retryable, or the case would pass on the message arm and leave the numeric
        // arms unpinned - which is what the first version of this case did.
        throw Object.assign(new Error("operation refused by the storage engine"), { code: 112 });
      }
      return { count: 1 };
    });
    db.orders.findMany.mockResolvedValue([{ id: "order-1", total: 200 }]);
    const logged = jest.spyOn(logger, "error");

    const { res } = await call(validBody);

    expect(res.send).toHaveBeenCalledWith({ clientSecret: "secret_123" });
    expect(attempts).toBe(2);
    expect(logged).not.toHaveBeenCalled();
    logged.mockRestore();
  });

  // The other arm of the same predicate, and the one the code documents as a decision
  // rather than an omission: the fee write keys on the order id, so a duplicate key is
  // something wrong with the row rather than a race to lose, and three attempts cannot
  // change it. The case above covers "a failure a second attempt cannot fix" with a value
  // error; this one holds the exclusion itself, so adding P2002 to the retryable set - or
  // widening it to a P2 prefix - reds here instead of passing as a friendlier retry.
  it("tries a duplicate-key fee write exactly once", async () => {
    let attempts = 0;
    db.orders.updateMany.mockImplementation(async (args: any) => {
      if (!("platformFeeMinor" in (args?.data ?? {}))) return { count: 1 };
      attempts += 1;
      throw Object.assign(new Error("E11000 duplicate key error collection: orders"), { code: "P2002" });
    });
    db.orders.findMany.mockResolvedValue([{ id: "order-1", total: 200 }]);
    const logged = jest.spyOn(logger, "error");

    await call(validBody);

    expect(attempts).toBe(1);
    const said = logged.mock.calls.map((c) => String(c[0])).join("\n");
    expect(said).toContain("after 1 attempt.");
    logged.mockRestore();
  });

  // Bounded: three attempts, then the log. The count is in the message so a
  // reader knows how many tries the gap survived without reading the code.
  it("gives up after three attempts and says how many it made", async () => {
    let attempts = 0;
    db.orders.updateMany.mockImplementation(async (args: any) => {
      if (!("platformFeeMinor" in (args?.data ?? {}))) return { count: 1 };
      attempts += 1;
      throw Object.assign(new Error("Server has closed the connection"), { code: "P1017" });
    });
    db.orders.findMany.mockResolvedValue([{ id: "order-1", total: 200 }]);
    const logged = jest.spyOn(logger, "error");

    await call(validBody);

    expect(attempts).toBe(3);
    const said = logged.mock.calls.map((c) => String(c[0])).join("\n");
    expect(said).toContain("after 3 attempts.");
    expect(said).toContain("order-1");
    logged.mockRestore();
  });

  // The happy path leaves the loop and says nothing. The first cut of the retry had
  // no exit on success: a write that landed fell back to the top of the loop, wrote
  // the same rows three times, and then reached the failure line, which printed with
  // a null error - every good checkout reporting a fee it never lost. This case is
  // what catches that, and it is the one the diff reads as obviously safe.
  it("writes the fee once and logs nothing when the write lands", async () => {
    let attempts = 0;
    db.orders.updateMany.mockImplementation(async (args: any) => {
      if ("platformFeeMinor" in (args?.data ?? {})) attempts += 1;
      return { count: 1 };
    });
    db.orders.findMany.mockResolvedValue([{ id: "order-1", total: 200 }]);
    const logged = jest.spyOn(logger, "error");

    await call(validBody);

    expect(attempts).toBe(1);
    expect(logged).not.toHaveBeenCalled();
    logged.mockRestore();
  });

  it("records the fee the reused intent holds, not the one the rate computes", async () => {
    mockedRedis.get.mockResolvedValue(
      JSON.stringify({ ...session, paymentIntentId: "pi_existing" }),
    );
    // The intent keeps its own fee when its amount is unchanged: 1500 here,
    // where the rate would say 2000. Stripe charges 1500, so the order says 1500.
    (globalThis as any).__stripe.paymentIntents.retrieve.mockResolvedValue({
      id: "pi_existing",
      status: "requires_confirmation",
      amount: 20000,
      metadata: { platformFeeMinor: "1500" },
      client_secret: "secret_existing",
    });

    db.orders.findMany.mockResolvedValue([{ id: "order-1", total: 200 }]);
    const { res } = await call(validBody);

    expect((globalThis as any).__stripe.paymentIntents.update).not.toHaveBeenCalled();
    expect(db.orders.updateMany).toHaveBeenCalledWith({
      where: { id: "order-1", status: "pending_payment" },
      data: { platformFeeRecordedAt: expect.any(Date), platformFeeMinor: 1500, fundsHeldBy: "platform"      },
    });
    expect(db.orders.updateMany).not.toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ fundsHeldBy: "platform", platformFeeMinor: 2000 }) }),
    );
    expect(res.send).toHaveBeenCalledWith({ clientSecret: "secret_existing" });
  });

  // A reused intent that still carries an application fee is a destination
  // charge: Stripe pays the seller at capture, so the row records the seller as
  // the holder and the wallet never counts that money. Stripe has no update that
  // removes a transfer or an application fee, so this follows the intent rather
  // than the deploy.
  it("records the application fee a reused intent still carries, not the one the rate computes", async () => {
    // An intent minted before this change keeps its application fee: the fee is
    // a property of the mint and Stripe still collects it on reuse, and this
    // change does not clear it. Recording the recomputed number would disagree
    // with the money taken.
    mockedRedis.get.mockResolvedValue(
      JSON.stringify({ ...session, paymentIntentId: "pi_existing" }),
    );
    (globalThis as any).__stripe.paymentIntents.retrieve.mockResolvedValue({
      id: "pi_existing",
      status: "requires_confirmation",
      amount: 20000,
      application_fee_amount: 1500,
      transfer_data: { destination: "acct_seller" },
      client_secret: "secret_existing",
    });

    db.orders.findMany.mockResolvedValue([{ id: "order-1", total: 200 }]);
    await call(validBody);

    expect((globalThis as any).__stripe.paymentIntents.update).not.toHaveBeenCalled();
    expect(db.orders.updateMany).toHaveBeenCalledWith({
      where: { id: "order-1", status: "pending_payment" },
      data: { platformFeeRecordedAt: expect.any(Date), platformFeeMinor: 1500, fundsHeldBy: "seller"      },
    });
  });

  it("records the fee computed now when a reused intent carries none of its own", async () => {
    // An intent minted before the fee moved into metadata has no number to copy
    // and no application fee Stripe would take, so the computed one is the only
    // one there is. It must not record 0: that would read as a fee-free sale.
    mockedRedis.get.mockResolvedValue(
      JSON.stringify({ ...session, paymentIntentId: "pi_existing" }),
    );
    (globalThis as any).__stripe.paymentIntents.retrieve.mockResolvedValue({
      id: "pi_existing",
      status: "requires_confirmation",
      amount: 20000,
      client_secret: "secret_existing",
    });

    db.orders.findMany.mockResolvedValue([{ id: "order-1", total: 200 }]);
    await call(validBody);

    expect(db.orders.updateMany).toHaveBeenCalledWith({
      where: { id: "order-1", status: "pending_payment" },
      data: { platformFeeMinor: 2000, platformFeeRecordedAt: expect.any(Date), fundsHeldBy: "platform"      },
    });
  });

  it("reads the destination, not the fee, when a reused intent carries a transfer and no fee", async () => {
    // The case that separates the destination read from the fee proxy it replaced:
    // a fee that floored to zero left application_fee_amount at 0, so the old test
    // called this intent the platform's while Stripe was still transferring the
    // sale to the seller. Reverting the read to the application-fee test makes this
    // case fail, which is the point of it.
    mockedRedis.get.mockResolvedValue(
      JSON.stringify({ ...session, paymentIntentId: "pi_existing" }),
    );
    (globalThis as any).__stripe.paymentIntents.retrieve.mockResolvedValue({
      id: "pi_existing",
      status: "requires_confirmation",
      amount: 20000,
      application_fee_amount: 0,
      transfer_data: { destination: "acct_seller" },
      client_secret: "secret_existing",
    });

    db.orders.findMany.mockResolvedValue([{ id: "order-1", total: 200 }]);
    await call(validBody);

    expect(db.orders.updateMany).toHaveBeenCalledWith({
      where: { id: "order-1", status: "pending_payment" },
      data: { platformFeeRecordedAt: expect.any(Date), platformFeeMinor: 2000, fundsHeldBy: "seller"      },
    });
  });

  it("records the new fee when a reused intent minted after this change has its amount updated", async () => {
    // No application_fee_amount: this intent was minted by the code below, so
    // the only fee it carries is the metadata the update rewrites.
    mockedRedis.get.mockResolvedValue(
      JSON.stringify({ ...session, paymentIntentId: "pi_existing" }),
    );
    (globalThis as any).__stripe.paymentIntents.retrieve.mockResolvedValue({
      id: "pi_existing",
      status: "requires_confirmation",
      amount: 15000,
      metadata: { platformFeeMinor: "1500" },
      client_secret: "secret_existing",
    });

    db.orders.findMany.mockResolvedValue([{ id: "order-1", total: 200 }]);
    await call(validBody);

    expect((globalThis as any).__stripe.paymentIntents.update).toHaveBeenCalledWith(
      "pi_existing",
      { amount: 20000, metadata: { platformFeeMinor: "2000" } },
    );
    expect(db.orders.updateMany).toHaveBeenCalledWith({
      where: { id: "order-1", status: "pending_payment" },
      data: { platformFeeRecordedAt: expect.any(Date), platformFeeMinor: 2000, fundsHeldBy: "platform"      },
    });
  });

  it("records the mint fee, not a stale metadata stamp, on an unchanged reuse", async () => {
    // Probe B: the intent carries both an application fee (what Stripe takes)
    // and a metadata stamp (what this code would write for a fresh intent). The
    // mint fee wins, or a stale stamp outranks the money.
    mockedRedis.get.mockResolvedValue(
      JSON.stringify({ ...session, paymentIntentId: "pi_existing" }),
    );
    (globalThis as any).__stripe.paymentIntents.retrieve.mockResolvedValue({
      id: "pi_existing",
      status: "requires_confirmation",
      amount: 20000,
      application_fee_amount: 1500,
      transfer_data: { destination: "acct_seller" },
      metadata: { platformFeeMinor: "2000" },
      client_secret: "secret_existing",
    });

    db.orders.findMany.mockResolvedValue([{ id: "order-1", total: 200 }]);
    await call(validBody);

    expect((globalThis as any).__stripe.paymentIntents.update).not.toHaveBeenCalled();
    expect(db.orders.updateMany).toHaveBeenCalledWith({
      where: { id: "order-1", status: "pending_payment" },
      data: { platformFeeRecordedAt: expect.any(Date), platformFeeMinor: 1500, fundsHeldBy: "seller"      },
    });
  });

  it("does not stamp a recomputed fee onto an intent that carries a mint fee", async () => {
    // Probe A, and the poisoning it prevents: the amount moved, so the intent is
    // updated, but the update must not write a metadata stamp the intent's own
    // application fee disagrees with.
    mockedRedis.get.mockResolvedValue(
      JSON.stringify({ ...session, paymentIntentId: "pi_existing" }),
    );
    (globalThis as any).__stripe.paymentIntents.retrieve.mockResolvedValue({
      id: "pi_existing",
      status: "requires_confirmation",
      amount: 15000,
      application_fee_amount: 1500,
      transfer_data: { destination: "acct_seller" },
      client_secret: "secret_existing",
    });

    db.orders.findMany.mockResolvedValue([{ id: "order-1", total: 200 }]);
    await call(validBody);

    expect((globalThis as any).__stripe.paymentIntents.update).toHaveBeenCalledWith(
      "pi_existing",
      { amount: 20000 },
    );
  });

  it("records the application fee a changed-amount reuse still carries", async () => {
    // The straddle case on the other path: the intent was minted with an
    // application fee, the cart total moved, and the update rewrites the amount
    // and the metadata. Stripe still takes the minted fee on that intent, so
    // that is what the books record - not the number the new amount computes.
    mockedRedis.get.mockResolvedValue(
      JSON.stringify({ ...session, paymentIntentId: "pi_existing" }),
    );
    (globalThis as any).__stripe.paymentIntents.retrieve.mockResolvedValue({
      id: "pi_existing",
      status: "requires_confirmation",
      amount: 15000,
      application_fee_amount: 1500,
      transfer_data: { destination: "acct_seller" },
      client_secret: "secret_existing",
    });

    db.orders.findMany.mockResolvedValue([{ id: "order-1", total: 200 }]);
    await call(validBody);

    // The amount moves, and only the amount: a metadata stamp here would carry
    // the recomputed fee onto an intent whose own fee is what Stripe takes.
    expect((globalThis as any).__stripe.paymentIntents.update).toHaveBeenCalledWith(
      "pi_existing",
      { amount: 20000 },
    );
    expect(db.orders.updateMany).toHaveBeenCalledWith({
      where: { id: "order-1", status: "pending_payment" },
      data: { platformFeeRecordedAt: expect.any(Date), platformFeeMinor: 1500, fundsHeldBy: "seller"      },
    });
  });

  it("asks for a session id", async () => {
    const { res } = await call({ amount: 200, sellerStripeAccountId: "acct_1" });

    expect(res.status).toHaveBeenCalledWith(400);
    expect(mockedRedis.get).not.toHaveBeenCalled();
  });

  it("starts a card payment for a shop that never connected a Stripe account", async () => {
    // The onboarding guard is gone with the destination charge. A page that
    // sends no seller account id at all - which is what an unonboarded seller's
    // checkout looks like - still gets an intent, and the buyer is not sent to
    // cash on delivery for it.
    const { res } = await call({ amount: 200, sessionId: "session-1" });

    expect(res.send).toHaveBeenCalledWith({ clientSecret: "secret_123" });
    expect((globalThis as any).__stripe.accounts.retrieve).not.toHaveBeenCalled();
  });

  it("rejects a session that does not exist", async () => {
    mockedRedis.get.mockResolvedValue(null);
    // No order of it either: the start-again answer is for a session with
    // nothing left, and this is what that looks like.
    db.orders.findFirst.mockResolvedValue(null);

    const { res } = await call(validBody);

    expect(res.status).toHaveBeenCalledWith(404);
    // The page keys on the code, so a missing session is not just a 404: it is
    // the same start-again answer as a session that vanished mid-request.
    expect(res.json).toHaveBeenCalledWith(
      expect.objectContaining({ code: "checkout_session_gone" }),
    );
  });

  it("rejects a session that belongs to someone else", async () => {
    const { res } = await call(validBody, { id: "user-2" });

    expect(res.status).toHaveBeenCalledWith(403);
  });

  it("ignores a seller account id that is not part of this checkout", async () => {
    // The id is no longer a destination and no longer a permission, so a stale
    // one - a page cached before this change - cannot block the payment.
    const { res } = await call({ ...validBody, sellerStripeAccountId: "acct_other" });

    expect(res.send).toHaveBeenCalledWith({ clientSecret: "secret_123" });
    const create = (globalThis as any).__stripe.paymentIntents.create.mock.calls[0][0];
    expect(create.transfer_data).toBeUndefined();
  });

  it("refuses a card payment for a cart from several shops", async () => {
    mockedRedis.get.mockResolvedValue(
      JSON.stringify({
        ...session,
        sellers: [{ stripeAccountId: "acct_1" }, { stripeAccountId: "acct_2" }],
      }),
    );

    const { res } = await call(validBody);

    expect(res.status).toHaveBeenCalledWith(400);
    const stripeMock = (globalThis as any).__stripe;
    expect(stripeMock.paymentIntents.create).not.toHaveBeenCalled();
  });

  it("answers 409 when prices changed since the session started", async () => {
    (revalidateSessionTotal as jest.Mock).mockRejectedValueOnce(new PriceChangedError());

    const { res, next } = await call(validBody);

    expect(res.status).toHaveBeenCalledWith(409);
    expect(next).not.toHaveBeenCalled();
    expect((globalThis as any).__stripe.paymentIntents.create).not.toHaveBeenCalled();
  });

  it("answers 409 when the seller made personalization required after the session started", async () => {
    // Row 314 follow-up: the last step refuses too, so a field turned on between
    // the session being created and the buyer paying cannot be paid around.
    (revalidateSessionTotal as jest.Mock).mockRejectedValueOnce(
      new PersonalizationRequiredAtConfirmError(
        "Mug needs your personalization details before you can order it. Add them and check out again.",
      ),
    );

    const { res, next } = await call(validBody);

    expect(res.status).toHaveBeenCalledWith(409);
    expect(next).not.toHaveBeenCalled();
    expect((globalThis as any).__stripe.paymentIntents.create).not.toHaveBeenCalled();
  });

  it("rejects an amount the client made up", async () => {
    const { res } = await call({ ...validBody, amount: 1 });

    expect(res.status).toHaveBeenCalledWith(400);
    // The body carries a sentence a client can show, and a code it can act on.
    // The status stays 400: an amount the client made up is a malformed request,
    // not a conflict with the server's state (that is the 409 above, for a total
    // that changed under the buyer).
    expect(res.json).toHaveBeenCalledWith({
      status: "error",
      message:
        "The amount does not match this checkout's total. Reload the checkout and try again.",
      code: "amount_mismatch",
    });
  });

  it("rejects a total below the minimum", async () => {
    mockedRedis.get.mockResolvedValue(JSON.stringify({ ...session, totalAmount: 20 }));

    const { res } = await call({ ...validBody, amount: 20 });

    expect(res.status).toHaveBeenCalledWith(400);
  });

  // The commission is a share of what the shop sells. Delivery is money the shop hands to a carrier
  // and never keeps, so a fee taken on it is commission on somebody else's charge - and the shop pays
  // it out of the goods. Nothing caught this because no case in the file priced a delivery at all:
  // every session here carries no `shippingTotalMinor`, so `totalAmount` was the goods figure in all
  // of them and the two bases were the same number.
  it("takes the platform's cut on the goods, not on the delivery the shop hands to a carrier", async () => {
    // Two shops, two parcels: the destination's 45 EGP is charged once per shipment, so the buyer pays
    // 100 of goods plus 90 of delivery, and the session says both figures the way checkout wrote them.
    mockedRedis.get.mockResolvedValue(
      JSON.stringify({ ...session, totalAmount: 190, goodsTotal: 100, shippingTotalMinor: 9000 }),
    );
    db.orders.findMany.mockResolvedValue([
      { id: "order-a", total: 50, discountAmount: 0 },
      { id: "order-b", total: 50, discountAmount: 0 },
    ]);

    const { res } = await call({ ...validBody, amount: 190 });

    const create = (globalThis as any).__stripe.paymentIntents.create.mock.calls[0][0];
    // The buyer pays both figures - goods and postage - so the charge is the total.
    expect(create.amount).toBe(19000);
    // And the commission is 10% of the 100 of goods: 1000 minor units. 1900 is what the same
    // arithmetic gives on the total, which is 9 EGP of commission on postage the shop never saw.
    expect(Number(create.metadata.platformFeeMinor)).toBe(1000);
    // The split is over the goods each shop sold, so the fee the two rows carry still sums to the fee
    // the intent charges - the delivery figure is in neither row's base.
    expect(db.orders.updateMany).toHaveBeenCalledWith({
      where: { id: "order-a", status: "pending_payment" },
      data: { platformFeeRecordedAt: expect.any(Date), platformFeeMinor: 500, fundsHeldBy: "platform" },
    });
    expect(db.orders.updateMany).toHaveBeenCalledWith({
      where: { id: "order-b", status: "pending_payment" },
      data: { platformFeeRecordedAt: expect.any(Date), platformFeeMinor: 500, fundsHeldBy: "platform" },
    });
    expect(res.send).toHaveBeenCalledWith({ clientSecret: "secret_123" });
  });

  it("prices a session written before delivery was priced on its total, which was the goods figure then", async () => {
    // The fallback arm, and the only shape that reaches it: a session stored before delivery was
    // priced carries no `goodsTotal`, and on that session `totalAmount` IS the goods figure because the
    // delivery component did not exist. Nothing is subtracted, so a checkout that began before the
    // deploy is priced exactly as it was when it began - 100 of goods, 1000 minor units of commission.
    mockedRedis.get.mockResolvedValue(JSON.stringify({ ...session, totalAmount: 100 }));

    const { res } = await call({ ...validBody, amount: 100 });

    const create = (globalThis as any).__stripe.paymentIntents.create.mock.calls[0][0];
    expect(Number(create.metadata.platformFeeMinor)).toBe(1000);
    expect(res.send).toHaveBeenCalledWith({ clientSecret: "secret_123" });
  });

  it("measures the minimum order on the goods, not on goods plus delivery", async () => {
    // 40 of goods and 15 of delivery clears a 50 floor if the floor is read off the total, and the
    // floor is a rule about what the shop sells. The buyer is refused, and told which figure is short.
    mockedRedis.get.mockResolvedValue(
      JSON.stringify({ ...session, totalAmount: 55, goodsTotal: 40, shippingTotalMinor: 1500 }),
    );

    const { res } = await call({ ...validBody, amount: 55 });

    expect(res.status).toHaveBeenCalledWith(400);
    expect(res.json.mock.calls[0][0].code).toBe("below_minimum");
    expect(res.json.mock.calls[0][0].message).toContain("40");
    expect((globalThis as any).__stripe.paymentIntents.create).not.toHaveBeenCalled();
  });


  it("never asks Stripe about the seller's account, so a disabled account cannot block a card order", async () => {
    // Bingo collects the payment; the seller's Connect state is not part of the
    // charge any more. Reading it here would be a gate with nothing behind it.
    const { res } = await call(validBody);

    expect((globalThis as any).__stripe.accounts.retrieve).not.toHaveBeenCalled();
    expect(res.send).toHaveBeenCalledWith({ clientSecret: "secret_123" });
  });

  it("counts only Stripe's own invalid-request error as proof a resource is missing", () => {
    // The one question the predicate answers. Everything shaped like the code
    // but not said by Stripe is false, because acting on it walks away from a
    // live intent or blames a seller for an outage.
    expect(
      isStripeResourceMissing(
        new realStripeErrors.StripeInvalidRequestError({ code: "resource_missing" }, "gone"),
      ),
    ).toBe(true);
    const wrapped: any = new Error("socket hang up");
    wrapped.code = "resource_missing";
    wrapped.statusCode = 404;
    expect(isStripeResourceMissing(wrapped)).toBe(false);
    expect(isStripeResourceMissing({ code: "resource_missing" })).toBe(false);
    expect(isStripeResourceMissing(null)).toBe(false);
  });

  it("does not mint a replacement when the stored intent's read only looks like Stripe's", async () => {
    // The stored intent may still be payable. A wrapped error carrying Stripe's
    // code is not proof it is gone, and minting a replacement here is a second
    // chargeable intent for a checkout that never stopped working.
    mockedRedis.get.mockResolvedValue(JSON.stringify({ ...session, paymentIntentId: "pi_stored" }));
    const wrapped: any = new Error("socket hang up");
    wrapped.code = "resource_missing";
    wrapped.statusCode = 404;
    (globalThis as any).__stripe.paymentIntents.retrieve.mockRejectedValueOnce(wrapped);

    const { next } = await call(validBody);

    expect((globalThis as any).__stripe.paymentIntents.create).not.toHaveBeenCalled();
    expect(next).toHaveBeenCalled();
  });

  it("mints a replacement when Stripe itself says the stored intent is gone", async () => {
    mockedRedis.get.mockResolvedValue(JSON.stringify({ ...session, paymentIntentId: "pi_stored" }));
    (globalThis as any).__stripe.paymentIntents.retrieve.mockRejectedValueOnce(
      new realStripeErrors.StripeInvalidRequestError(
        { code: "resource_missing", statusCode: 404 },
        "No such payment_intent",
      ),
    );

    const { res } = await call(validBody);

    expect((globalThis as any).__stripe.paymentIntents.create).toHaveBeenCalled();
    expect(res.send).toHaveBeenCalledWith({ clientSecret: "secret_123" });
  });

  it("creates the intent for the session total with the platform fee", async () => {
    const { res } = await call(validBody);

    expect(res.send).toHaveBeenCalledWith({ clientSecret: "secret_123" });
    // No destination and no application fee: the payment lands on Bingo's own
    // account, and the fee the orders record travels in metadata.
    expect((globalThis as any).__stripe.paymentIntents.create).toHaveBeenCalledWith(
      {
        amount: 20000,
        currency: "EGP",
        allowed_payment_method_types: ["card"],
        metadata: {
          sessionId: "session-1",
          userId: "user-1",
          platformFeeMinor: "2000",
        },
      },
      { idempotencyKey: "pi-session-1-20000" },
    );
    // the session remembers the intent so retries and the webhook can match it,
    // and it keeps the checkout window as its expiry rather than losing it
    expect(mockedRedis.set).toHaveBeenCalledWith(
      "payment-session:session-1",
      expect.stringContaining('"paymentIntentId":"pi_1"'),
      "EX",
      RESERVATION_MINUTES * 60,
      "XX",
    );
  });

  // The write lands after the Stripe call, so the key can be gone by then: it
  // expired, or a replaced checkout deleted it. KEEPTTL on a missing key creates
  // one with no expiry at all, which left the session alive forever, pointing at
  // orders the sweep was about to abandon. The write carries the window's
  // remaining seconds, and XX keeps it from re-creating a key that is gone.
  it("writes the session back with the checkout window's TTL, and never re-creates it", async () => {
    mockedRedis.get.mockResolvedValue(
      JSON.stringify({ ...session, startedAt: new Date().toISOString() }),
    );

    await call(validBody);

    const [, , flag, seconds, onlyIfPresent] = mockedRedis.set.mock.calls.at(-1);
    expect(flag).toBe("EX");
    // A full reservation window, because the session was started just now.
    expect(seconds).toBe(RESERVATION_MINUTES * 60);
    expect(onlyIfPresent).toBe("XX");
  });

  // XX keeps a gone key gone, which is the point - but it also means the write
  // can fail silently: no throw, and the return value is the only thing that
  // says whether it landed. The intent still gets stamped on the orders and the
  // webhook still claims abandoned ones, so the money can be matched; the
  // session's own record of the intent is what disappears. That is invisible
  // unless the write's answer is read, so the case is logged rather than
  // swallowed, and the checkout still completes.
  it("logs when the session was gone and the write with XX did nothing", async () => {
    mockedRedis.set.mockResolvedValue(null);
    const warn = jest.spyOn(logger, "warning");

    const { res } = await call(validBody);

    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0][0])).toContain("session-1");
    expect(String(warn.mock.calls[0][0])).toContain("pi_1");
    // Not fatal: the buyer still gets the client secret, and the intent is still
    // on the orders for the webhook to find.
    expect(res.send).toHaveBeenCalledWith({ clientSecret: "secret_123" });
    expect(db.orders.updateMany).toHaveBeenCalled();
  });

  // The same write, when it lands: nothing to report.
  it("says nothing when the session write lands", async () => {
    mockedRedis.set.mockResolvedValue("OK");
    const warn = jest.spyOn(logger, "warning");

    const { res } = await call(validBody);

    expect(warn).not.toHaveBeenCalled();
    expect(res.send).toHaveBeenCalledWith({ clientSecret: "secret_123" });
  });

  it("reuses the session's open intent instead of minting a second one", async () => {
    mockedRedis.get.mockResolvedValue(
      JSON.stringify({ ...session, paymentIntentId: "pi_existing" }),
    );
    (globalThis as any).__stripe.paymentIntents.retrieve.mockResolvedValue({
      id: "pi_existing",
      status: "requires_payment_method",
      amount: 20000,
      client_secret: "secret_existing",
    });

    const { res } = await call(validBody);

    expect(res.send).toHaveBeenCalledWith({ clientSecret: "secret_existing" });
    expect((globalThis as any).__stripe.paymentIntents.create).not.toHaveBeenCalled();
    expect((globalThis as any).__stripe.paymentIntents.update).not.toHaveBeenCalled();
  });

  it("updates the amount when the cart total changed on the same intent", async () => {
    mockedRedis.get.mockResolvedValue(
      JSON.stringify({ ...session, paymentIntentId: "pi_existing" }),
    );
    (globalThis as any).__stripe.paymentIntents.retrieve.mockResolvedValue({
      id: "pi_existing",
      status: "requires_confirmation",
      amount: 15000,
      client_secret: "secret_existing",
    });

    const { res } = await call(validBody);

    expect((globalThis as any).__stripe.paymentIntents.update).toHaveBeenCalledWith(
      "pi_existing",
      { amount: 20000, metadata: { platformFeeMinor: "2000" } },
    );
    expect((globalThis as any).__stripe.paymentIntents.create).not.toHaveBeenCalled();
    expect(res.send).toHaveBeenCalledWith({ clientSecret: "secret_existing" });
  });

  it("mints a fresh intent when the stored one can no longer be paid", async () => {
    mockedRedis.get.mockResolvedValue(
      JSON.stringify({ ...session, paymentIntentId: "pi_canceled" }),
    );
    (globalThis as any).__stripe.paymentIntents.retrieve.mockResolvedValue({
      id: "pi_canceled",
      status: "canceled",
    });

    const { res } = await call(validBody);

    expect((globalThis as any).__stripe.paymentIntents.create).toHaveBeenCalled();
    expect(res.send).toHaveBeenCalledWith({ clientSecret: "secret_123" });
  });

  // Stripe answers a repeated idempotency key with the object it already holds.
  // Keyed only on session and amount, a replacement recomputed the dead intent's
  // key and Stripe handed back its secret: the buyer got a payment form that
  // could never be confirmed. The intent being replaced is what makes the key
  // new, and it is the only thing that can, because an intent id is minted once
  // and a session never points back at one it has left.
  it("keys a replacement on the intent it replaces", async () => {
    mockedRedis.get.mockResolvedValue(
      JSON.stringify({ ...session, paymentIntentId: "pi_canceled" }),
    );
    (globalThis as any).__stripe.paymentIntents.retrieve.mockResolvedValue({
      id: "pi_canceled",
      status: "canceled",
    });

    await call(validBody);

    expect((globalThis as any).__stripe.paymentIntents.create).toHaveBeenCalledWith(
      expect.anything(),
      { idempotencyKey: "pi-session-1-20000-replacing-pi_canceled" },
    );
  });

  // Two requests can read the session before either writes its replacement. Both
  // compute the key from what the session stored, so both ask for the same one
  // and Stripe creates a single intent rather than two that could both be paid.
  it("computes the same key for a duplicate that raced the replacement", async () => {
    mockedRedis.get.mockResolvedValue(
      JSON.stringify({ ...session, paymentIntentId: "pi_canceled" }),
    );
    (globalThis as any).__stripe.paymentIntents.retrieve.mockResolvedValue({
      id: "pi_canceled",
      status: "canceled",
    });

    await call(validBody);
    await call(validBody);

    const keys = (globalThis as any).__stripe.paymentIntents.create.mock.calls.map(
      (c: any[]) => c[1].idempotencyKey,
    );
    expect(keys).toEqual([
      "pi-session-1-20000-replacing-pi_canceled",
      "pi-session-1-20000-replacing-pi_canceled",
    ]);
  });
});
