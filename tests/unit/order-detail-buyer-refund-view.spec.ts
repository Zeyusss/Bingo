// What the buyer's order detail is allowed to know about a refund.
//
// The buyer's page can only say that part of an order came back if the payload carries
// a figure for it, and until this view existed the buyer's detail carried no refund
// amount at all - the seller's view held every one of them. The buyer's detail now carries
// two figures: the SETTLED amount, money that actually moved, which answers "what came
// back", and the committed one, because the page's owed line is committed less settled and
// with the settled column alone that subtraction has no first term - the live stack
// measured a hand-pending row carrying 8000 committed and 3000 settled, and the block
// printed no owed figure. The committed figure does not ride on the list, which computes no
// remainder, and the rest of the seller's view is still the shop's business.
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

import { refundStatusOf } from "../../packages/utils/refund-status";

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

it("sends the buyer the refusal kind, so a refused check does not read as a refused send", () => {
  // The select and the response are the same view for the buyer, so this line is the payload.
  expect(orderDetailSelect("buyer").refundRefusalKind).toBe(true);

  // And the reader the buyer's page runs over that payload: `refundWordInsteadOfPaid` ->
  // `refundStatusOf`, which asks `providerRefusedRefund`. A refused CHECK writes the stamp and
  // `manual` just as a refused send does, so without the kind this answers `manual_refused` and the
  // buyer is told a send was refused that never happened.
  const row = {
    paymentMethod: "card",
    refundStatus: "manual",
    refundProviderRefusedAt: new Date("2026-12-05T09:00:00Z"),
    refundRefusalKind: "refused_check",
  };
  expect(refundStatusOf(row as any)).toBe("manual");

  // The second half, and the reason the assertion above is about the select rather than about a
  // fixture: drop the field - the shape the view had before this cut - and the same row answers the
  // send's word. So removing the line from the view reds this case, which is what makes it a case
  // about the query rather than about a row someone typed.
  const { refundRefusalKind: _dropped, ...withoutKind } = row;
  expect(refundStatusOf(withoutKind as any)).toBe("manual_refused");
});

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
  // Every one of them but the two the buyer's detail carries for the reasons its cases below
  // state: the commitment, which the owed line subtracts from, and the unattributed mark, which
  // qualifies the settled figure the page prints. These two are the shop's own arithmetic and
  // nothing on the buyer's page reads them.
  for (const field of SELLER_ONLY.filter((key) => key !== "refundedMinor" && key !== "refundUnattributedAt")) {
    expect(buyer[field]).toBeUndefined();
  }
});

it("gives the buyer's detail the committed figure the owed line subtracts from, and not the list", () => {
  // The page's owed line is committed less settled. With only the settled column the
  // remainder is null and the block prints no owed figure at all, which is what the live
  // stack found on a hand-pending row carrying 8000 in the column and 3000 settled: the arm
  // #2094 added was right and starved of its input. This is the payload half of that fix.
  const detail = orderDetailLineView("buyer") as Record<string, unknown>;
  expect(detail.refundedMinor).toBe(true);
  // The select and the response are the same view, so the query asks for it too.
  expect(orderDetailSelect("buyer").refundedMinor).toBe(true);
  // The list row computes no remainder, so the figure does not ride there.
  expect(orderListSelect("buyer") as Record<string, unknown>).not.toHaveProperty("refundedMinor");
});

it("gives the buyer's detail the mark that says its refund figure cannot be priced", () => {
  // The buyer's page prints the settled figure as money that came back. On a row where money
  // moved and nobody recorded how much, that figure is one we cannot vouch for, and the page had
  // no way to know: the mark was on the seller's and the admin's views only. The rule it carries
  // is that the column is not trusted there, and a surface that prints the column without it
  // prints a number nothing can qualify.
  const detail = orderDetailLineView("buyer") as Record<string, unknown>;
  expect(detail.refundUnattributedAt).toBe(true);
  expect(orderDetailSelect("buyer").refundUnattributedAt).toBe(true);
  // Detail only: the list row prints no figure, so the mark would ride on a response that reads
  // nothing, which is the shape these views exist to prevent.
  expect(orderListSelect("buyer") as Record<string, unknown>).not.toHaveProperty("refundUnattributedAt");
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
  const committed: true = orderDetailSelect("buyer").refundedMinor;
  const disputed: true = orderDetailSelect("buyer").deliveryDisputedAt;
  expect(settled).toBe(true);
  expect(committed).toBe(true);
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
