// GET /order/api/cases/:orderId reads one case: the buyer sees their own, the
// shop the case is on sees its own, an admin sees any. The seller half never
// matched, because isAuthenticated puts a seller on req.seller while the check
// compared req.user.id against the shop's sellerId - so a shop asking for its own
// case was compared against "undefined" and refused.
jest.mock("@packages/libs/prisma", () => {
  const prisma: any = {
    // getCase asks the id question first, and it is asked in the database's own types: the
    // column is @db.ObjectId and six live rows hold a plain string, so the id is matched
    // against both and the typed read then follows by _id.
    case_reopen_requests: {
      findFirst: jest.fn(async () => null),
      findMany: jest.fn(async () => []),
      create: jest.fn(async (args: any) => args?.data ?? {}),
      updateMany: jest.fn(async () => ({ count: 1 })),
    },
    order_cases: { findFirst: jest.fn(), aggregateRaw: jest.fn(async () => [{ _id: { $oid: "case-1" } }]) },
    case_events: { findMany: jest.fn() },
    shops: { findUnique: jest.fn() },
    // The admin's read now asks the order whether a chargeback stands in the way of
    // a hand payout, so the mock has to answer that query as well as the case one.
    orders: { findUnique: jest.fn() },
    // The admin's read asks the ledger whether a person paid this by hand - the settle route's own
    // cod_settlement debit - so the mock has to answer that query too. Without it the read throws
    // before it answers, and every case here fails on a status it never called.
    ledger_entries: { findFirst: jest.fn(), findMany: jest.fn(), count: jest.fn(), aggregate: jest.fn() },
  };
  return { __esModule: true, default: prisma };
});
// The case read signs photo URLs at read time through ImageKit, which this spec does not
// exercise: mocked so the assertion is about which links are handed out.
jest.mock("@packages/libs/imagekit/case-photos", () => ({
  isStoredCasePhotoPath: (path: unknown) => typeof path === "string" && path.startsWith("/case_photos/"),
  signedCasePhotoUrl: (path: string) => `https://signed.example${path}?expires=600`,
  uploadCasePhoto: jest.fn(async () => ({ fileId: "file-1", path: "/case_photos/p1.webp" })),
  deleteCasePhoto: jest.fn(async () => true),
}));
jest.mock("../../apps/order-service/src/utils/case-decision", () => ({
  decideCase: jest.fn(),
  settleManualRefund: jest.fn(),
  setFundsFrozen: jest.fn(async () => {}),
}));

import prisma from "@packages/libs/prisma";
import { getCase } from "../../apps/order-service/src/controllers/order/cases";

// A real ObjectId string: `getCase` refuses an order id the driver could not parse, and a
// fixture id that is not one would be testing the refusal instead of the case.
const ORDER_ID = "64b7f0f0f0f0f0f0f0f0f0f0";

const db = prisma as any;

const theCase = {
  id: "case-1",
  orderId: ORDER_ID,
  shopId: "shop-1",
  userId: "buyer-1",
  status: "open",
  openedAt: new Date("2026-12-01T10:00:00Z"),
  // The provider's handle on the money: a seller's copy must not carry it.
  refundReference: "pi_3Qsecret",
  // The structured close reason, which only the seller's order detail may read - and only
  // after checking the order still records the loss. It is on the row here so each reader's
  // payload is asserted to leave it out.
  refundCloseReason: "chargeback_closed_without_payout",
  photos: [{ fileId: "file-1", path: "/case_photos/p1.webp" }],
};

// An order carrying no chargeback: the read must answer null, not a sentence.
const NO_DISPUTE = {
  needsReconciliationAt: null,
  reconciliationReason: null,
  chargebackLostAt: null,
  chargebackLostMinor: null,
};

const makeRes = () => {
  const res: any = {};
  res.status = jest.fn().mockReturnValue(res);
  res.json = jest.fn().mockReturnValue(res);
  return res;
};

const read = async (identity: { user?: any; seller?: any }) => {
  const res = makeRes();
  const next = jest.fn();
  await getCase({ params: { orderId: ORDER_ID }, ...identity } as any, res, next);
  return { res, next, body: res.json.mock.calls[0]?.[0] };
};

beforeEach(() => {
  jest.clearAllMocks();
  db.order_cases.findFirst.mockResolvedValue({ ...theCase });
  db.case_events.findMany.mockResolvedValue([]);
  db.shops.findUnique.mockImplementation(async ({ where }: any) =>
    where.id === "shop-1" ? { id: "shop-1", sellerId: "seller-1" } : null,
  );
  db.orders.findUnique.mockResolvedValue(NO_DISPUTE);
  // No settle-route debit on this case, which is what the ledger answers for a case no person paid
  // by hand. Undefined would read as "a row came back" and make every case here a hand payout.
  db.ledger_entries.findFirst.mockResolvedValue(null);
});

describe("who may read a case", () => {
  it("lets the shop the case is on read it", async () => {
    const { res, next, body } = await read({ seller: { id: "seller-1", role: "seller" } });

    expect(next).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(200);
    expect(body.role).toBe("seller");
    expect(body.case.refundReference).toBeUndefined();
    // The close reason is gated on the order's current loss record in the seller's order
    // detail (orders.ts:4460-4476). A case page carries no such check, so it says nothing.
    expect(body.case.refundCloseReason).toBeUndefined();
  });

  it("refuses another shop", async () => {
    const { res, body } = await read({ seller: { id: "seller-2", role: "seller" } });

    expect(res.status).toHaveBeenCalledWith(403);
    expect(body.message).toBe("This case is not on your account.");
  });

  it("still lets the buyer read their own case", async () => {
    const { res, body } = await read({ user: { id: "buyer-1", role: "user" } });

    expect(res.status).toHaveBeenCalledWith(200);
    expect(body.role).toBe("buyer");
    expect(body.case.refundReference).toBe("pi_3Qsecret");
    expect(body.case.refundCloseReason).toBeUndefined();
  });

  it("lets an admin read any case", async () => {
    const { res, body } = await read({ user: { id: "admin-1", role: "admin" } });

    expect(res.status).toHaveBeenCalledWith(200);
    expect(body.role).toBe("admin");
  });
});

// The admin's panel is the screen that records a hand payout, so the read carries
// the reason it must not: a chargeback already took the money back, and paying by
// hand on top of it pays the buyer twice. Pinned in both directions, because a
// field that is always null reads the same as one that is never set.
describe("the hand payout the panel must not offer", () => {
  it("tells an admin the bank already returned the money", async () => {
    db.orders.findUnique.mockResolvedValue({
      needsReconciliationAt: null,
      reconciliationReason: null,
      chargebackLostAt: new Date("2026-12-05T09:00:00Z"),
      chargebackLostMinor: 25000,
    });

    const { res, body } = await read({ user: { id: "admin-1", role: "admin" } });

    expect(res.status).toHaveBeenCalledWith(200);
    expect(body.handPayoutBlocked).toBe(
      "This payment was taken back through a chargeback, so the buyer already has the money. " +
        "Recording a hand payout would pay them twice, so nothing was written and nothing " +
        "should be sent by hand on this order.",
    );
  });

  it("says nothing on an order with no dispute on it", async () => {
    const { body } = await read({ user: { id: "admin-1", role: "admin" } });

    expect(body.handPayoutBlocked).toBeNull();
  });

  it("reads the order for a buyer for one column, and none of the money", async () => {
    // The buyer's copy never carried the field and must not start: the order read that prices a
    // hand payout is the admin branch's. The buyer's copy does make one order read of its own - the
    // delivery date the reopen window is measured from - so this pins what that read may ask for
    // rather than whether it happens: one call, one column, and no money column on it.
    const { body } = await read({ user: { id: "buyer-1", role: "buyer" } });

    expect(db.orders.findUnique).toHaveBeenCalledTimes(1);
    expect(db.orders.findUnique.mock.calls[0][0].select).toEqual({ estimatedDeliveryAt: true });
    // The field is on every response and null for a buyer: the panel's sentence is
    // an admin's, and the buyer's page has no hand payout to refuse.
    expect(body.handPayoutBlocked).toBeNull();
  });

  it("asks the order for the columns the panel needs and nothing else", async () => {
    // The admin read is a new query on a route that already returned the case, and a
    // mocked client answers whatever it is asked: the shape of the select is the part
    // no assertion on the answer can see. Widening it would send fields off the order
    // row (addresses, payment ids) through a route that never meant to carry them, so
    // the select is pinned whole rather than by the four keys being present.
    await read({ user: { id: "admin-1", role: "admin" } });

    // Two reads, two questions: the delivery date the reopen window is measured from, and the
    // hand-payout columns below. The second is the one this case pins.
    expect(db.orders.findUnique).toHaveBeenCalledTimes(2);
    const delivery = db.orders.findUnique.mock.calls.map(([arg]: any) => arg.select).find((select: any) => select?.estimatedDeliveryAt);
    expect(delivery).toEqual({ estimatedDeliveryAt: true });
    const call = db.orders.findUnique.mock.calls.map(([arg]: any) => arg).find((arg: any) => !arg.select?.estimatedDeliveryAt);
    expect(call.where).toEqual({ id: ORDER_ID });
    expect(call.select).toEqual({
      // Row 1302: the order's own status rides with the stamp, for the screen that
      // closes a case without a payout. Still no money column.
      status: true,
      needsReconciliationAt: true,
      // Row 1189: the kind decides the row's action, so it is one of the columns this read
      // asks for. The sentence stays beside it as the fallback.
      reconciliationKind: true,
      reconciliationReason: true,
      chargebackLostAt: true,
      chargebackLostMinor: true,
      // Row 1300: the panel has to name what a person still has to hand over, which
      // is the decision less the money that settled since the decision was made, so
      // it needs both the marker and the figure it stood at.
      refundSettledMinor: true,
      refundSettledBaseMinor: true,
      refundSettledAt: true,
      // The panel closes a row it cannot price only when the order reads refunded.
      refundStatus: true,
      // The cap a decision committed to, which the admin order page prints as the figure the
      // decision named (`apps/admin-ui/src/app/order/[id]/page.tsx:87` and its comment at :114).
      // The pin above is about fields that must not ride a seller-facing route - addresses and
      // provider ids - and a refunded amount is neither: it is a money figure about the order this
      // panel is about. Adding it is the panel reading it, not the route carrying it for later.
      refundedMinor: true,
      // The figure the order records as still owed. The panel draws its clear control from
      // it, and the route that clears refuses a row recording none, so the control cannot be
      // offered without the number being read here. It is the only column this select gained
      // for the clear, and it is a money column the panel already spoke about: the case row
      // carries the same figure, and the panel's own comment says why it prices from the
      // order's numbers rather than the row's.
      refundOwedMinor: true,
    });
  });
});

// The panel prices the payout from three numbers: the decision on the case, what
// the provider has already returned on the order, and the figure that stood when
// the decision wrote its cap. The last two are the admin's only - the buyer and the
// shop read the case, not the order's money.
describe("what the hand payout panel is told", () => {
  it("answers an admin with the marker and the base it is measured from", async () => {
    db.orders.findUnique.mockResolvedValue({ ...NO_DISPUTE, refundSettledMinor: 50000, refundSettledBaseMinor: 20000 });

    const { body } = await read({ user: { id: "admin-1", role: "admin" } });

    expect(body.refundSettledMinor).toBe(50000);
    expect(body.refundSettledBaseMinor).toBe(20000);
  });

  it("answers an admin with the order's own refund status, and nobody else", async () => {
    db.orders.findUnique.mockResolvedValue({ ...NO_DISPUTE, refundStatus: "refunded" });
    const admin = await read({ user: { id: "admin-1", role: "admin" } });
    expect(admin.body.orderRefundStatus).toBe("refunded");
    db.orders.findUnique.mockClear();
    const buyer = await read({ user: { id: "buyer-1", role: "buyer" } });
    expect(buyer.body.orderRefundStatus).toBeNull();
  });

  it("answers nothing owed back as null, not as a missing field", async () => {
    // The panel tells a number from an absent field: null is "nothing has gone back"
    // and it prices the whole decision, while an absent field is an older server and
    // it names no amount at all. Both have to arrive distinguishable.
    const { body } = await read({ user: { id: "admin-1", role: "admin" } });

    expect(body).toHaveProperty("refundSettledMinor");
    // A resolved number, not null: `caseHandRefundPrice` is what decides whether a figure may
    // be named, and it needs the marker to answer. A row with no settled money sends 0, which
    // is "nothing has settled", and the status beside it is what turns a refunded row into the
    // unprovable arm.
    expect(body.refundSettledMinor).toBe(0);
    expect(body).toHaveProperty("refundSettledBaseMinor");
    expect(body.refundSettledBaseMinor).toBeNull();
  });

  it("sends a number on every shape of the order, so the panel never has to read an absent field", async () => {
    // The panel keeps a shim for a response that does not carry `refundSettledMinor` (an
    // older server, `priceOfPayload`'s undefined bail-out). This case is what stops the shim
    // from quietly becoming a state again: whatever the order's row holds - no field at all,
    // an explicit null, or a real marker - the route answers a number, because the panel
    // cannot tell "nothing has settled" from "this build cannot say" once the field is gone.
    // The bug that started this was the route sending null and the panel reading it as a fact.
    const shapes: Array<[string, any, number]> = [
      ["no field at all", {}, 0],
      ["an explicit null", { refundSettledMinor: null }, 0],
      ["a real marker", { refundSettledMinor: 50000 }, 50000],
    ];
    for (const [shape, row, expected] of shapes) {
      db.orders.findUnique.mockResolvedValue({ ...NO_DISPUTE, ...row });
      const { body } = await read({ user: { id: "admin-1", role: "admin" } });
      expect([shape, typeof body.refundSettledMinor]).toEqual([shape, "number"]);
      expect([shape, body.refundSettledMinor]).toEqual([shape, expected]);
      db.orders.findUnique.mockClear();
    }
  });

  it("does not answer a buyer with the order's money", async () => {
    const { body } = await read({ user: { id: "buyer-1", role: "buyer" } });

    // The non-admin arm reaches the same default as the no-record arm, so it now sends the
    // resolved 0 rather than null. What must not happen is a money read: the buyer's one order
    // read is the delivery date the reopen window is measured from, and it asks for that column
    // alone.
    expect(body.refundSettledMinor).toBe(0);
    expect(body.refundSettledBaseMinor).toBeNull();
    expect(db.orders.findUnique.mock.calls.map(([arg]: any) => arg.select)).toEqual([
      { estimatedDeliveryAt: true },
    ]);
  });
});

// A buyer's photo of what went wrong is evidence, and the seller is allowed to see it: their
// page asks them to answer about the item, and asking someone to answer about damage they
// cannot see is a notice that cannot be acted on. What a reader gets is a link that expires,
// never the file id.
describe("the buyer's photos on a case", () => {
  it("are handed to the seller as a signed link", async () => {
    const { body } = await read({ seller: { id: "seller-1", role: "seller" } });

    expect(body.photos).toEqual([{ url: "https://signed.example/case_photos/p1.webp?expires=600" }]);
  });

  it("are handed to the buyer the same way", async () => {
    const { body } = await read({ user: { id: "buyer-1", role: "user" } });

    expect(body.photos).toEqual([{ url: "https://signed.example/case_photos/p1.webp?expires=600" }]);
  });
});
