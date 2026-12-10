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
  decideCase: jest.fn(),
  settleManualRefund: jest.fn(),
  setFundsFrozen: jest.fn(async () => {}),
}));

import { orderReturnWindowDays } from "../../apps/order-service/src/controllers/order/cases";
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
