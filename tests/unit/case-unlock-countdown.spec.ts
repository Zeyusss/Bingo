// Row 315: what the buyer is shown while a not-received case is refused.
//
// The countdown the buyer reads is unlockAt from GET /help-request, and the route
// falls back to the stored caseUnlockedAt - written when the request was created as
// max(the seller's 48 hours, the estimate). So a refusal that carries no date of its
// own still showed one: an in-transit parcel whose estimate had passed was shown an
// already-elapsed countdown and then refused when the buyer tapped it, a state they
// could not change by waiting. The refusal now decides the countdown.
const prisma: any = {
  orders: { findUnique: jest.fn() },
  // Row 221: the case window reads the order's lines and their products' windows. This
  // fixture's order is written without lines, so the read answers nothing and the platform
  // default applies - the same window these suites saw before the window was read at all.
  // A test that wants a seller's own window sets it in its own fixture.
  order_items: { findMany: jest.fn(async () => []) },
  products: { findMany: jest.fn(async () => []) },

  order_cases: { findFirst: jest.fn() },
  help_requests: { findFirst: jest.fn() },
};
jest.mock("@packages/libs/prisma", () => ({ __esModule: true, default: prisma }));
jest.mock("../../apps/order-service/src/utils/case-decision", () => ({
  decideCase: jest.fn(),
  settleManualRefund: jest.fn(),
  setFundsFrozen: jest.fn(async () => {}),
}));

import { getHelpRequest } from "../../apps/order-service/src/controllers/order/cases";

const DAY = 24 * 60 * 60 * 1000;
const now = Date.now();
const at = (msAgo: number) => new Date(now - msAgo);

const order = {
  id: "order-1",
  userId: "buyer-1",
  status: "Paid",
  isDeleted: false,
  refundStatus: null,
  fundsFrozenAt: null,
  estimatedDeliveryAt: null as Date | null,
  deliveryStatus: "Shipped",
};

// The ask is three days old, so the seller's 48 hours are up and only the date can
// hold the case back.
const helpRequest = (unlockedAt: Date) => ({
  id: "req-1",
  orderId: "order-1",
  userId: "buyer-1",
  type: "not_received",
  createdAt: at(3 * DAY),
  caseOpenedAt: null,
  caseUnlockedAt: unlockedAt,
});

const read = async () => {
  const res: any = {};
  res.status = jest.fn().mockReturnValue(res);
  res.json = jest.fn().mockReturnValue(res);
  await getHelpRequest(
    { params: { orderId: "order-1" }, user: { id: "buyer-1" } } as any,
    res,
    jest.fn(),
  );
  return res.json.mock.calls[0][0];
};

beforeEach(() => {
  jest.clearAllMocks();
  prisma.orders.findUnique.mockResolvedValue({ ...order });
  prisma.order_cases.findFirst.mockResolvedValue(null);
});

it("refuses a second case once the order's case has been decided", async () => {
  // Row 1185: the route reads the order's decided case and passes it to the rule, so the
  // buyer is told the case was decided and that a second one cannot open - not at a case that is
  // running, which is what the open-case refusal says.
  prisma.help_requests.findFirst.mockResolvedValue(helpRequest(at(0)));
  prisma.order_cases.findFirst.mockImplementation(async ({ where }: any) =>
    Array.isArray(where?.status?.in) && where.status.in.includes("decided")
      ? { id: "case-1", status: "decided", decidedAt: at(DAY) }
      : null,
  );

  const body = await read();

  expect(body.canOpenCase).toBe(false);
  expect(body.reason).toBe("case_already_decided");
  expect(body.reasonSentence).toContain("decided");
  expect(body.reasonSentence).toContain("second case cannot be opened");
  // No countdown: a decided case has no date to wait for.
  expect(body.unlockAt).toBeNull();
});

it("tells the buyer the case was decided on the request that opened it", async () => {
  // The path a buyer takes by opening the order page after a decision, with no fresh
  // message: the latest request is the one that opened the case, so it carries
  // caseOpenedAt, and the page prints whatever reasonSentence the read returns.
  prisma.help_requests.findFirst.mockResolvedValue({ ...helpRequest(at(0)), caseOpenedAt: at(DAY) });
  prisma.order_cases.findFirst.mockImplementation(async ({ where }: any) =>
    Array.isArray(where?.status?.in) && where.status.in.includes("decided")
      ? { id: "case-1", status: "decided", decidedAt: at(DAY) }
      : null,
  );

  const body = await read();

  expect(body.canOpenCase).toBe(false);
  expect(body.reason).toBe("case_already_decided");
  expect(body.reasonSentence).toContain("second case cannot be opened");
});

it("shows no countdown while the carrier still holds the parcel", async () => {
  const estimate = at(2 * DAY);
  prisma.orders.findUnique.mockResolvedValue({ ...order, estimatedDeliveryAt: estimate, deliveryStatus: "Out for Delivery" });
  // The stored unlock is the past estimate: the value the route used to fall back to.
  prisma.help_requests.findFirst.mockResolvedValue(helpRequest(estimate));

  const body = await read();

  expect(body.canOpenCase).toBe(false);
  expect(body.reason).toBe("in_transit");
  // Not the estimate, which has passed, and not the stored copy of it either.
  expect(body.unlockAt).toBeNull();
});

it("shows the estimate as the countdown when the date itself is what holds it", async () => {
  const estimate = at(-2 * DAY);
  prisma.orders.findUnique.mockResolvedValue({ ...order, estimatedDeliveryAt: estimate, deliveryStatus: "Delivered" });
  prisma.help_requests.findFirst.mockResolvedValue(helpRequest(at(3 * DAY)));

  const body = await read();

  expect(body.reason).toBe("locked");
  expect(body.unlockAt).toEqual(estimate);
});

it("shows no countdown when there is no delivery date at all", async () => {
  prisma.orders.findUnique.mockResolvedValue({ ...order, estimatedDeliveryAt: null });
  prisma.help_requests.findFirst.mockResolvedValue(helpRequest(at(3 * DAY)));

  const body = await read();

  expect(body.reason).toBe("no_estimate");
  expect(body.unlockAt).toBeNull();
});
