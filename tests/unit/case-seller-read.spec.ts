// GET /order/api/cases/:orderId reads one case: the buyer sees their own, the
// shop the case is on sees its own, an admin sees any. The seller half never
// matched, because isAuthenticated puts a seller on req.seller while the check
// compared req.user.id against the shop's sellerId - so a shop asking for its own
// case was compared against "undefined" and refused.
jest.mock("@packages/libs/prisma", () => {
  const prisma: any = {
    order_cases: { findFirst: jest.fn() },
    case_events: { findMany: jest.fn() },
    shops: { findUnique: jest.fn() },
  };
  return { __esModule: true, default: prisma };
});
jest.mock("../../apps/order-service/src/utils/case-decision", () => ({
  decideCase: jest.fn(),
  settleManualRefund: jest.fn(),
  setFundsFrozen: jest.fn(async () => {}),
}));

import prisma from "@packages/libs/prisma";
import { getCase } from "../../apps/order-service/src/controllers/order/cases";

const db = prisma as any;

const theCase = {
  id: "case-1",
  orderId: "order-1",
  shopId: "shop-1",
  userId: "buyer-1",
  status: "open",
  openedAt: new Date("2026-12-01T10:00:00Z"),
  // The provider's handle on the money: a seller's copy must not carry it.
  refundReference: "pi_3Qsecret",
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
  await getCase({ params: { orderId: "order-1" }, ...identity } as any, res, next);
  return { res, next, body: res.json.mock.calls[0]?.[0] };
};

beforeEach(() => {
  jest.clearAllMocks();
  db.order_cases.findFirst.mockResolvedValue({ ...theCase });
  db.case_events.findMany.mockResolvedValue([]);
  db.shops.findUnique.mockImplementation(async ({ where }: any) =>
    where.id === "shop-1" ? { id: "shop-1", sellerId: "seller-1" } : null,
  );
});

describe("who may read a case", () => {
  it("lets the shop the case is on read it", async () => {
    const { res, next, body } = await read({ seller: { id: "seller-1", role: "seller" } });

    expect(next).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(200);
    expect(body.role).toBe("seller");
    expect(body.case.refundReference).toBeUndefined();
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
  });

  it("lets an admin read any case", async () => {
    const { res, body } = await read({ user: { id: "admin-1", role: "admin" } });

    expect(res.status).toHaveBeenCalledWith(200);
    expect(body.role).toBe("admin");
  });
});
