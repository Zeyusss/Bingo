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

  order_cases: { aggregateRaw: jest.fn(async () => []), findMany: jest.fn(async () => []), findFirst: jest.fn() },
  help_requests: { findFirst: jest.fn() },
};
jest.mock("@packages/libs/prisma", () => ({ __esModule: true, default: prisma }));
jest.mock("../../apps/order-service/src/utils/case-decision", () => ({
  // The reopen clears the marker its own decision left, so every factory that stubs this module
  // needs the member or the call is `undefined` at runtime and the suite passes for the wrong reason.
  clearDecidedMarker: jest.fn(async () => {}),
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
  prisma.order_cases.aggregateRaw.mockResolvedValue([]);
  prisma.order_cases.findMany.mockResolvedValue([]);
});

// A case the typed read cannot see, answered the way the database answers it: the pipeline
// matches a plain-string orderId, and the typed reads by orderId match nothing.
const stringRowCase = (status: string, extra: Record<string, any> = {}) => {
  prisma.order_cases.aggregateRaw.mockResolvedValue([{ _id: { $oid: `case-${status}` } }]);
  prisma.order_cases.findMany.mockImplementation(async ({ where }: any) => {
    const statuses: string[] = where?.status?.in ?? [];
    return statuses.includes(status)
      ? [{ id: `case-${status}`, status, openedAt: at(DAY), decidedAt: status === "decided" ? at(2 * DAY) : null, ...extra }]
      : [];
  });
};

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

it("treats an order whose only case was closed as already decided", async () => {
  // `closed` is the other state that ends a case, and it is the one a read keyed on `decided`
  // alone misses: the buyer would be told no case exists and a second one would open over an
  // order whose question was answered. Both handlers read the pair through one helper, so this
  // case is what makes dropping `closed` from that list visible - the mock answers only when the
  // where actually asks for it.
  prisma.help_requests.findFirst.mockResolvedValue(helpRequest(at(0)));
  prisma.order_cases.findFirst.mockImplementation(async ({ where }: any) => {
    const statuses: string[] = where?.status?.in ?? [];
    return statuses.includes("closed")
      ? { id: "case-1", status: "closed", decidedAt: at(DAY) }
      : null;
  });

  const body = await read();

  expect(body.canOpenCase).toBe(false);
  expect(body.reason).toBe("case_already_decided");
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

// The page states the last day the window is open, and the date comes off this payload
// rather than from a second computation in the screen.
it("answers with the last day the case window is open", async () => {
  const estimate = at(2 * DAY);
  prisma.orders.findUnique.mockResolvedValue({ ...order, estimatedDeliveryAt: estimate, deliveryStatus: "Delivered" });
  // The ask is three days old, so the seller's 48 hours are up and the case is open.
  prisma.help_requests.findFirst.mockResolvedValue(helpRequest(at(3 * DAY)));

  const body = await read();

  expect(body.canOpenCase).toBe(true);
  // The end of the printed day in Cairo, not estimate + 30 days: the route answers what the
  // rule says, and the rule closes the window at the end of the day it names.
  const cairoDay = (d: Date) =>
    new Intl.DateTimeFormat("en-CA", { timeZone: "Africa/Cairo", year: "numeric", month: "2-digit", day: "2-digit" }).format(d);
  const cairoClock = new Intl.DateTimeFormat("en-GB", {
    timeZone: "Africa/Cairo",
    hour12: false,
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  }).format(body.closesAt);
  expect(cairoDay(body.closesAt)).toBe(cairoDay(new Date(estimate.getTime() + 30 * DAY)));
  expect(cairoClock).toBe("23:59:59");
});

it("states the deadline even when the buyer has not asked yet", async () => {
  const estimate = at(2 * DAY);
  prisma.orders.findUnique.mockResolvedValue({ ...order, estimatedDeliveryAt: estimate, deliveryStatus: "Delivered" });
  prisma.help_requests.findFirst.mockResolvedValue(null);

  const body = await read();

  expect(body.helpRequest).toBeNull();
  // The window is a fact about the order, not about the ask: it is already running.
  expect(body.closesAt.getTime()).toBeGreaterThan(estimate.getTime());
});

it("refuses a second case when the open one holds a plain-string order id", async () => {
  // The arm nothing tested: the typed read answers nothing because the row's orderId is a
  // string, and the both-types read is the only thing that sees the case that makes this
  // screen's button unavailable.
  prisma.help_requests.findFirst.mockResolvedValue(helpRequest(at(3 * DAY)));
  stringRowCase("awaiting_seller");

  const body = await read();

  expect(body.canOpenCase).toBe(false);
  expect(String(body.reason)).toContain("case");
});

it("refuses a second case when the decided one holds a plain-string order id", async () => {
  prisma.help_requests.findFirst.mockResolvedValue(helpRequest(at(0)));
  stringRowCase("decided");

  const body = await read();

  expect(body.canOpenCase).toBe(false);
  expect(body.reason).toBe("case_already_decided");
});
