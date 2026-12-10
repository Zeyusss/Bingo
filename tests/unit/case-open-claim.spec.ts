// Opening a case claims the help request.
//
// caseOpenedAt is written by this route and nowhere else, and it is never
// cleared, so it is the request's permanent record that a case was opened on it.
// The seller's answer reads it as one of the two conditions that make a request
// answerable, which means two writers touch one document: the open writes this
// field, the answer writes sellerFirstReplyAt.
//
// The write used to be an unconditional update, so it recorded a claim it had
// not won: a second open whose read happened before the first one committed
// still wrote the flag and still created a case row. It is an updateMany now,
// with the flag unset as its condition, and the loser answers 409 without
// creating anything.
// A distinct client inside the transaction, the way a real one is: with the same
// object handed back, a claim moved outside the callback passes just as happily,
// and claim-before-create is the whole point of this route.
const tx = {
  order_cases: { create: jest.fn() },
  help_requests: { updateMany: jest.fn() },
  // The order's frozen mark is the second claim: one transaction can take it from
  // unset, so two opens on two asks of one order cannot both create a case.
  orders: { updateMany: jest.fn() },
  case_events: { create: jest.fn() },
};
const prisma: any = {
  orders: { findUnique: jest.fn() },
  // Row 221: the case window reads the order's lines and their products' windows. This
  // fixture's order is written without lines, so the resolver answers the schema's ceiling
  // (30 days), not the platform default of 14: a read that cannot name the window gives the
  // widest one the product could have had. That number decides nothing here only because
  // these fixtures carry no deliveredAt, so the delivered clock is null and the window stays
  // open either way - which is exactly why naming the wrong constant in this comment would
  // sit here until someone adds a delivery date. A test that wants a seller's own window
  // sets it in its own fixture.
  order_items: { findMany: jest.fn(async () => []) },
  products: { findMany: jest.fn(async () => []) },

  // A working users.findMany on the outer client, answering with a different admin
  // than the transaction's pool does. The owner assertions below then fail on two
  // counts if the pick is moved out of the transaction, instead of passing because
  // this double happened to be missing the method.
  users: { findMany: jest.fn(async () => [{ id: "outer-admin" }]) },
  order_cases: { findFirst: jest.fn(), create: jest.fn() },
  help_requests: { findFirst: jest.fn(), findUnique: jest.fn(), updateMany: jest.fn() },
  case_events: { create: jest.fn() },
  $transaction: jest.fn(async (fn: any) => fn(tx)),
};
prisma.__tx = tx;
// The admin pool the case's owner is picked from, inside the same transaction.
// One admin, so the pick is deterministic here; the picking itself is covered in
// case-owner.spec.ts.
(tx as any).users = { findMany: jest.fn(async () => [{ id: "admin-1" }]) };

jest.mock("@packages/libs/prisma", () => ({ __esModule: true, default: prisma }));
jest.mock("../../apps/order-service/src/utils/case-decision", () => ({
  decideCase: jest.fn(),
  settleManualRefund: jest.fn(),
  setFundsFrozen: jest.fn(async () => {}),
}));

import { openCase } from "../../apps/order-service/src/controllers/order/cases";

const { setFundsFrozen } = require("../../apps/order-service/src/utils/case-decision");

const DAY = 24 * 60 * 60 * 1000;

const makeRes = () => {
  const res: any = {};
  res.status = jest.fn().mockReturnValue(res);
  res.json = jest.fn().mockReturnValue(res);
  return res;
};

const order = {
  id: "order-1",
  userId: "buyer-1",
  shopId: "shop-1",
  status: "Paid",
  isDeleted: false,
  estimatedDeliveryAt: null,
  refundStatus: null,
  fundsFrozenAt: null,
  openCaseId: null,
};

// Unlocked: the seller's 48 hours are up.
const helpRequest = {
  id: "req-1",
  orderId: "order-1",
  userId: "buyer-1",
  shopId: "shop-1",
  type: "damaged",
  createdAt: new Date(Date.now() - 3 * DAY),
  caseOpenedAt: null,
};

const conflict = () =>
  Object.assign(new Error("Transaction failed due to a write conflict or a deadlock."), { code: "P2034" });

let next: jest.Mock;

beforeEach(() => {
  jest.clearAllMocks();
  next = jest.fn();
  prisma.orders.findUnique.mockResolvedValue({ ...order });
  prisma.order_cases.findFirst.mockResolvedValue(null);
  prisma.help_requests.findFirst.mockResolvedValue({ ...helpRequest });
  prisma.help_requests.findUnique.mockResolvedValue({ ...helpRequest });
  tx.help_requests.updateMany.mockResolvedValue({ count: 1 });
  tx.orders.updateMany.mockResolvedValue({ count: 1 });
  tx.order_cases.create.mockResolvedValue({ id: "case-1", unlockReason: "seller_window_elapsed" });
  tx.case_events.create.mockResolvedValue({ id: "event-1" });
  prisma.$transaction.mockImplementation(async (fn: any) => fn(tx));
});

it("opens the case and claims the request with it", async () => {
  const res = makeRes();
  await openCase({ body: { orderId: "order-1" }, user: { id: "buyer-1" } } as any, res, next);

  expect(next).not.toHaveBeenCalled();
  expect(res.status).toHaveBeenCalledWith(201);
  // The claim and the case row both go through the transaction client.
  expect(tx.help_requests.updateMany).toHaveBeenCalledTimes(1);
  expect(tx.order_cases.create).toHaveBeenCalledTimes(1);
  // The owner is written by the same create, so the row cannot exist without one.
  // Delete the ownerAdminId line from the create and this assertion fails; make the
  // pick read prisma.users instead of tx.users and it fails too, because the pick
  // throws, the catch answers null, and the case opens unowned.
  expect(tx.order_cases.create).toHaveBeenCalledWith({
    data: expect.objectContaining({ ownerAdminId: "admin-1" }),
  });
  // And the outer client writes none of it: with any of these moved out of the
  // callback, the line below it fails.
  expect(prisma.help_requests.updateMany).not.toHaveBeenCalled();
  expect(prisma.order_cases.create).not.toHaveBeenCalled();
  expect(prisma.case_events.create).not.toHaveBeenCalled();
  // The pool is read through the transaction client too. Asserted by name rather
  // than inferred from the outer fake lacking users.findMany: with the pick moved
  // onto prisma, this read is the thing that changed.
  expect((tx as any).users.findMany).toHaveBeenCalledTimes(1);
  expect(prisma.users.findMany).not.toHaveBeenCalled();
  // The freeze is inside the same transaction, so an open case cannot exist
  // without the order marked.
  expect(setFundsFrozen).toHaveBeenCalledTimes(1);
  expect(setFundsFrozen).toHaveBeenCalledWith(expect.objectContaining({ tx }));
});

it("claims on caseOpenedAt alone, so an answer does not stop the buyer opening a case", async () => {
  // The seller answered and the buyer opens a case anyway: allowed, and it has to
  // stay allowed. Only the case flag is a condition here.
  prisma.help_requests.findFirst.mockResolvedValue({ ...helpRequest, sellerFirstReplyAt: new Date() });

  const res = makeRes();
  await openCase({ body: { orderId: "order-1" }, user: { id: "buyer-1" } } as any, res, next);

  const where = tx.help_requests.updateMany.mock.calls[0][0].where;
  expect(JSON.stringify(where)).toContain("caseOpenedAt");
  expect(JSON.stringify(where)).not.toContain("sellerFirstReplyAt");
  expect(res.status).toHaveBeenCalledWith(201);
});

it("refuses the open when another open claimed the request while this one was reading it", async () => {
  // The read above saw an unclaimed request; by the time the transaction runs,
  // the other open has committed the flag. This is the interleaving the
  // unconditional write could not see: it wrote the flag again and went on to
  // create a case row.
  tx.help_requests.updateMany.mockResolvedValue({ count: 0 });

  const res = makeRes();
  await openCase({ body: { orderId: "order-1" }, user: { id: "buyer-1" } } as any, res, next);

  expect(next).not.toHaveBeenCalled();
  expect(res.status).toHaveBeenCalledWith(409);
  // Nothing was created and nothing was frozen: the loser leaves no trace.
  expect(tx.order_cases.create).not.toHaveBeenCalled();
  expect(tx.case_events.create).not.toHaveBeenCalled();
  expect(setFundsFrozen).not.toHaveBeenCalled();
});

it("retries once when the seller's answer wrote the request at the same moment", async () => {
  // Both writers touch one document, so Mongo aborts one of them as a write
  // conflict. The answer wrote a different field, so the claim is still free:
  // the case opens, which is the order the buyer's own sequence would give.
  prisma.$transaction
    .mockRejectedValueOnce(conflict())
    .mockImplementationOnce(async (fn: any) => fn(tx));

  const res = makeRes();
  await openCase({ body: { orderId: "order-1" }, user: { id: "buyer-1" } } as any, res, next);

  expect(next).not.toHaveBeenCalled();
  expect(res.status).toHaveBeenCalledWith(201);
  expect(prisma.$transaction).toHaveBeenCalledTimes(2);
  // One case row, written by the attempt that committed.
  expect(tx.order_cases.create).toHaveBeenCalledTimes(1);
});

it("answers 409 when the retry conflicts too and the request is now claimed", async () => {
  prisma.$transaction.mockRejectedValue(conflict());
  prisma.help_requests.findUnique.mockResolvedValue({ ...helpRequest, caseOpenedAt: new Date() });

  const res = makeRes();
  await openCase({ body: { orderId: "order-1" }, user: { id: "buyer-1" } } as any, res, next);

  expect(next).not.toHaveBeenCalled();
  expect(res.status).toHaveBeenCalledWith(409);
  expect(tx.order_cases.create).not.toHaveBeenCalled();
});

it("hands a second conflict on an unclaimed request to the error middleware", async () => {
  // Conflicted twice with nothing claimed: this is not the buyer's answer to
  // give, and pretending it is a refusal would hide a real failure.
  prisma.$transaction.mockRejectedValue(conflict());
  prisma.help_requests.findUnique.mockResolvedValue({ ...helpRequest });

  const res = makeRes();
  await openCase({ body: { orderId: "order-1" }, user: { id: "buyer-1" } } as any, res, next);

  expect(next).toHaveBeenCalledWith(expect.objectContaining({ code: "P2034" }));
  expect(res.status).not.toHaveBeenCalled();
});

describe("one order, two asks", () => {
  // The request flag covers one ask. helpRequestId is unique per case, so a buyer
  // with two asks has two requests, and the only thing that can stop the second
  // case is the order - which is what the order's frozen mark now claims.

  it("claims the order, so the second ask's case cannot be created", async () => {
    // The interleaving: this open read "no open case" before the other committed,
    // and by the time it writes, the order's frozen mark is taken.
    tx.orders.updateMany.mockResolvedValue({ count: 0 });
    const res = makeRes();

    await openCase({ user: { id: "buyer-1" }, body: { orderId: "order-1" } } as any, res, next);

    expect(res.status).toHaveBeenCalledWith(409);
    expect(res.json.mock.calls[0][0].message).toContain("already has a case open");
    // Nothing of the second case stands.
    expect(tx.order_cases.create).not.toHaveBeenCalled();
    expect(setFundsFrozen).not.toHaveBeenCalled();
  });

  it("claims the order with the condition that it holds no frozen mark", async () => {
    const res = makeRes();

    await openCase({ user: { id: "buyer-1" }, body: { orderId: "order-1" } } as any, res, next);

    expect(res.status).toHaveBeenCalledWith(201);
    expect(tx.orders.updateMany).toHaveBeenCalledWith({
      // The mark, and the two states the eligibility read refused asked again as
      // conditions on the write (row 1470): an order a cancel claimed in between is
      // one a case may not open on.
      where: {
        id: "order-1",
        AND: [
          { OR: [{ fundsFrozenAt: null }, { fundsFrozenAt: { isSet: false } }] },
          { status: { not: "Cancelled" } },
          {
            OR: [
              { refundStatus: null },
              { refundStatus: { isSet: false } },
              { refundStatus: { not: "pending" } },
            ],
          },
        ],
      },
      data: { fundsFrozenAt: expect.any(Date)      },
    });
  });
});

  // The order's one-open-case index is the claim the code cannot make for itself, and
  // a refused create is not a failure: the case that won is open on this order and is
  // this buyer's. The route answers with it, in the shape a first open gets, instead of
  // an error over a case they already have. This is the refusal the index produces,
  // raised here as Prisma raises it; the index itself is proved against a real server
  // in tests/integration/open-case-index-live.spec.ts.
  it("answers with the case that won when the order's open-case index refuses the create", async () => {
    const won = { id: "case-won", orderId: "order-1", status: "awaiting_seller" };
    tx.order_cases.create.mockRejectedValue(Object.assign(new Error("E11000 duplicate key"), { code: "P2002" }));
    // The route reads this table for eligibility before it opens, and every one of those
    // reads has to answer "no open case" or the route never reaches the create. Only the
    // re-read after the refusal answers with the case that won, so the mock keys on the
    // refused create rather than on the where.
    prisma.order_cases.findFirst.mockImplementation(async () =>
      tx.order_cases.create.mock.calls.length > 0 ? won : null,
    );
    const res = makeRes();

    await openCase({ user: { id: "buyer-1" }, body: { orderId: "order-1" } } as any, res, next);

    expect(res.status).toHaveBeenCalledWith(200);
    expect(res.json.mock.calls[0][0].case).toEqual(won);
    // The lookup is the order's open case, not the ask's: the ask's own uniqueness is
    // the other constraint and it has no case to return.
    expect(prisma.order_cases.findFirst.mock.calls.at(-1)[0].where).toEqual({
      orderId: "order-1",
      status: { in: ["open", "awaiting_seller"] },
    });
  });

  it("still refuses with the sentence when the refused create left no open case to return", async () => {
    tx.order_cases.create.mockRejectedValue(Object.assign(new Error("E11000 duplicate key"), { code: "P2002" }));
    prisma.order_cases.findFirst.mockResolvedValue(null);
    const res = makeRes();

    await openCase({ user: { id: "buyer-1" }, body: { orderId: "order-1" } } as any, res, next);

    expect(res.status).toHaveBeenCalledWith(409);
    expect(res.json.mock.calls[0][0].message).toContain("already has a case open");
  });
