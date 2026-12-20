// Row 221: which window the case deadline counts from, when the order has more than one.
//
// The gate is pure, so the window is resolved by the caller in the cases route: the order's
// lines are read, their products' returnWindowDays are read, and the widest wins. That
// choice had no test behind it - the gate's own spec passes the number in - so this file
// drives the resolver itself, with doubles that answer like the database and misanswer if
// the filter it is supposed to send goes missing.
//
// Every unreadable state answers the schema's ceiling rather than the platform default: a
// fallback for a number it could not read must not pick the narrowest legal answer, and an
// order with no lines is a data fault rather than a buyer's state.
const WINDOWS: Record<string, number> = { "p-a": 7, "p-b": 14, "p-other": 30 };

const prisma: any = {
  // Answers this order's lines when asked for them, and this order's plus another order's
  // when asked without the filter - which is what makes the filter assertion below fail if
  // the where clause is dropped rather than merely renamed.
  order_items: {
    findMany: jest.fn(async (args: any) => {
      const mine = [{ productId: "p-a" }, { productId: "p-b" }];
      return args?.where?.orderId === "order-1" ? mine : [...mine, { productId: "p-other" }];
    }),
  },
  // Same shape for the products read: only the ids asked for, so a wider read brings in the
  // other order's 30-day product and changes the answer.
  products: {
    findMany: jest.fn(async (args: any) => {
      const ids: string[] = args?.where?.id?.in ?? Object.keys(WINDOWS);
      return ids.filter((id) => id in WINDOWS).map((id) => ({ returnWindowDays: WINDOWS[id] }));
    }),
  },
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

import { orderReturnWindowDays } from "../../apps/order-service/src/controllers/order/cases";
import { caseEligibility } from "../../apps/order-service/src/utils/case-rules";
import { RETURN_WINDOW_MAX_DAYS } from "@packages/utils/return-window";

beforeEach(() => {
  prisma.order_items.findMany.mockClear();
  prisma.products.findMany.mockClear();
});

it("takes the widest window on a mixed order", async () => {
  await expect(orderReturnWindowDays("order-1")).resolves.toBe(14);
});

it("reads this order's lines, not every line in the table", async () => {
  // The other order's product carries a 30-day window, so an unfiltered read would answer
  // 30 and this assertion would catch it.
  await expect(orderReturnWindowDays("order-1")).resolves.toBe(14);
  expect(prisma.order_items.findMany).toHaveBeenCalledWith(
    expect.objectContaining({ where: { orderId: "order-1" } }),
  );
  // And the products read asks only for the ids those lines named.
  expect(prisma.products.findMany).toHaveBeenCalledWith(
    expect.objectContaining({ where: { id: { in: ["p-a", "p-b"] } } }),
  );
});

it("answers the schema's ceiling when a product row did not come back", async () => {
  // A line whose product row is gone - deleted, or a read that lost it. The missing product
  // may be the widest on the order, so the default (14) would take days off a buyer whose
  // window may be 30.
  prisma.order_items.findMany.mockResolvedValueOnce([
    { productId: "p-a" },
    { productId: "p-gone" },
  ]);
  await expect(orderReturnWindowDays("order-1")).resolves.toBe(RETURN_WINDOW_MAX_DAYS);
});

it("answers the ceiling when the order has no lines at all", async () => {
  // The resolver cannot tell an order with no lines from a read that came back empty, and
  // both are a number it failed to produce: the ceiling, never the default. An order with
  // no lines is a data fault rather than a buyer's state, so nothing is lost there.
  prisma.order_items.findMany.mockResolvedValueOnce([]);
  await expect(orderReturnWindowDays("order-1")).resolves.toBe(RETURN_WINDOW_MAX_DAYS);
  expect(prisma.products.findMany).not.toHaveBeenCalled();
});

it("keeps a late delivery inside the window when the product read comes back empty", async () => {
  // The shape the ceiling buys, and the reason it is worth a case rather than a probe: a
  // 7-day product estimated for 1 March and delivered 25 days late on 26 March has a real
  // deadline of 2 April (arrival + 7), while the ceiling puts it at 25 April (arrival + 30).
  // Asked on 15 April - 20 days after delivery - the true window refuses and the ceiling
  // allows: thirteen days past the buyer's own deadline, and the difference between a
  // refusal and a case. The buyer is not being given anything they were promised; they are
  // being spared a refusal built on a number the read failed to produce.
  prisma.order_items.findMany.mockResolvedValueOnce([{ productId: "p-gone" }]);
  prisma.products.findMany.mockResolvedValueOnce([]);
  const resolved = await orderReturnWindowDays("order-1");
  expect(resolved).toBe(RETURN_WINDOW_MAX_DAYS);

  const order = {
    status: "Delivered",
    refundStatus: null,
    deliveryStatus: "Delivered",
    estimatedDeliveryAt: new Date("2026-03-01T00:00:00Z"),
    deliveredAt: new Date("2026-03-26T00:00:00Z"),
    createdAt: new Date("2026-02-20T00:00:00Z"),
  };
  const helpRequest = { createdAt: new Date("2026-03-01T00:00:00Z"), type: "not_received", caseOpenedAt: null };
  const askedAt = new Date("2026-04-15T00:00:00Z");
  const gate = (returnWindowDays: number) =>
    caseEligibility({ order, helpRequest, openCase: null, decidedCase: null, returnWindowDays, now: askedAt });

  expect(gate(7)).toMatchObject({ allowed: false, reason: "past_window" });
  expect(gate(resolved)).toMatchObject({ allowed: true });
});
