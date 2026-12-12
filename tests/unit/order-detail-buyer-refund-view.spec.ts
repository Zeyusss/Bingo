// What the buyer's order detail is allowed to know about a refund.
//
// The buyer's page can only say that part of an order came back if the payload carries
// a figure for it, and until this view existed the buyer's detail carried no refund
// amount at all - the seller's view held every one of them. The figure that goes to the
// buyer is the SETTLED amount, money that actually moved, and only that one: the
// committed figure can be non-zero while a payout is still pending, and the rest of the
// seller's view is the shop's business, not the buyer's.
// The controller's module graph reaches the database client and the queue clients at
// import time; none of the readers below touch them.
jest.mock("@packages/libs/prisma", () => {
  const prisma: any = {};
  return { __esModule: true, default: prisma, prisma, PrismaClient: class {} };
});

// The controller's module graph builds a Stripe client at import time, so the key has
// to exist before the require below; an import statement would be hoisted above this.
process.env.STRIPE_SECRET_KEY = process.env.STRIPE_SECRET_KEY || "sk_test_placeholder";
process.env.DATABASE_URL = process.env.DATABASE_URL || "postgresql://u:p@localhost:5432/db";

const {
  orderDetailLineView,
  orderDetailSelect,
  orderListSelect,
}: typeof import("../../apps/order-service/src/controllers/order/orders") = require("../../apps/order-service/src/controllers/order/orders");

const SELLER_ONLY = [
  "refundedMinor",
  "refundSettledBaseMinor",
  "refundOwedMinor",
  "refundUnattributedAt",
];

it("gives the buyer the settled refund figure", () => {
  expect(orderDetailLineView("buyer").refundSettledMinor).toBe(true);
  // The select and the response are the same view, so a page cannot read a field the
  // query never asked for.
  expect(orderDetailSelect("buyer").refundSettledMinor).toBe(true);
});

it("gives the buyer's list the same figure, and only that one", () => {
  const list = orderListSelect("buyer") as Record<string, unknown>;
  expect(list.refundSettledMinor).toBe(true);
  for (const field of SELLER_ONLY) {
    expect(list[field]).toBeUndefined();
  }
});

it("gives no staff list the buyer's figure, so the audience is not decoration", () => {
  // Every case above asks the buyer's list, so a conditional flipped to
  // audience !== "seller", or one that defaulted to buyer, would leave them all
  // green. The caller that does not exist yet is the reason the parameter is here.
  expect(orderListSelect("seller")).not.toHaveProperty("refundSettledMinor");
  expect(orderListSelect("admin")).not.toHaveProperty("refundSettledMinor");
});

it("keeps the seller's other refund figures away from the buyer", () => {
  const buyer = orderDetailLineView("buyer") as Record<string, unknown>;
  for (const field of SELLER_ONLY) {
    expect(buyer[field]).toBeUndefined();
  }
  // The committed figure in particular: it counts a decision's reservation, so a
  // pending payout would read on the buyer's page as money already returned.
  expect(buyer.refundedMinor).toBeUndefined();
});

it("gives the admin the figure its verdict is priced from, and keeps the seller's private extras off it", () => {
  const seller = orderDetailLineView("seller") as Record<string, unknown>;
  expect(seller.refundedMinor).toBe(true);
  // The seller keeps the settled figure for its own revenue rule: netRevenueOf is what the
  // seller's card nets, and it is the figure the admin card was built to agree with.
  expect(seller.refundSettledMinor).toBe(true);
  const admin = orderDetailLineView("admin") as Record<string, unknown>;
  expect(admin.refundedMinor).toBe(true);
  // The admin detail carries the settled figure too. An assertion that it did not was
  // pinning the tree before the header's verdict started reading it, which is the change
  // this list of views exists to police, not to forbid.
  expect(admin.refundSettledMinor).toBe(true);
  // And the unattributed stamp, which the same verdict reads: netRevenueOf treats an order
  // whose money moved with no amount recorded as no revenue at all.
  expect(admin.refundUnattributedAt).toBe(true);
  // What stays the seller's: the figures nothing on the admin's page adds up.
  for (const field of ["refundOwedMinor", "refundSettledBaseMinor"]) {
    expect(admin[field]).toBeUndefined();
  }
});

// The cases above prove the payload carries the field. They cannot prove the TYPE carries
// it, and that is the half that broke: the views were annotated `Record<string, true>`,
// which kept the runtime keys and erased them from the type, so a case could assert a
// field the object had and the spec type-check gate still fail the line. These lines pin
// the type. If a view goes back to `Record<string, true>` the two buyer reads stop
// compiling, and the two @ts-expect-error lines become unused directives, which the same
// gate reports as an error - so the erasure cannot return quietly in either direction.
it("types the buyer's figure in, and the other audiences' fields out", () => {
  const settled: true = orderDetailSelect("buyer").refundSettledMinor;
  const disputed: true = orderDetailSelect("buyer").deliveryDisputedAt;
  expect(settled).toBe(true);
  expect(disputed).toBe(true);
  // The seller's select carries the dispute stamp now, in the type as in the select: the cash
  // door's answer is computed from it, so the seller's screen cannot offer a door the route
  // would refuse. It is still absent from the seller's PAYLOAD - the answer travels as
  // `uncollectedCodClose` and the column does not go with it - and the projection spec pins that
  // half, so the two facts are asserted where each one lives.
  const sellerDisputed: true = orderDetailSelect("seller").deliveryDisputedAt;
  expect(sellerDisputed).toBe(true);
  // The admin carries it in the type as in the payload, because its card prices from it.
  const adminSettled: true = orderDetailSelect("admin").refundSettledMinor;
  expect(adminSettled).toBe(true);
  // @ts-expect-error - the admin's select carries no refundOwedMinor, in the type as in the payload
  expect(orderDetailSelect("admin").refundOwedMinor).toBeUndefined();
});
