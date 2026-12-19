// Two senders remind a buyer about one abandoned cart: the product service's
// cart sweep, and this service's recovery mail an hour after the order is
// abandoned. They disagreed about a line whose product can no longer be bought -
// the cart sweep dropped it and recomputed the total without it, the recovery
// mail kept it and quoted the order's total including it - so the same deleted
// product was an item to come back for in one mail and not in the other.
//
// The job is driven through the handler it registers, and what is asserted is
// the mail: the rows it carries and the total it quotes. A case that asserted
// the shared filter's shape would pass with the job free to stop using it.
type Handler = () => Promise<unknown>;

const mockHandlers: Record<string, Handler> = {};

jest.mock("@packages/libs/lifecycle", () => ({
  __esModule: true,
  scheduleJob: (name: string, _expression: string, handler: Handler) => {
    mockHandlers[name] = handler;
    return { stop: jest.fn(), start: jest.fn() };
  },
}));

jest.mock("@packages/libs/prisma", () => ({
  __esModule: true,
  default: {
    orders: { findMany: jest.fn(), updateMany: jest.fn() },
    products: { findMany: jest.fn() },
    abandoned_carts: { findUnique: jest.fn(), upsert: jest.fn() },
  },
}));

jest.mock("@packages/libs/cron-lock", () => ({
  __esModule: true,
  acquireCronLock: jest.fn(async () => true),
}));

jest.mock("@packages/libs/job-runs", () => ({
  __esModule: true,
  recordJobRun: jest.fn(async () => undefined),
}));

jest.mock("@packages/mail", () => ({ __esModule: true, sendEmail: jest.fn(async () => true) }));

jest.mock("@packages/utils/unsubscribe-token", () => ({
  __esModule: true,
  unsubscribeUrlFor: () => "https://bingo.test/unsubscribe",
}));

// One logger for the file, so a case can read what the job said. The refusal this file is about is
// a log line and nothing else - it sends no mail and writes nothing further - so a case that could
// not read the log could only assert the absence of a send, which a job that had silently dropped
// the row would also satisfy.
const mockLogInfo = jest.fn();
jest.mock("@packages/libs/logs/structured-logger", () => ({
  __esModule: true,
  createLogger: () => ({ info: mockLogInfo, warning: jest.fn(), error: jest.fn(), debug: jest.fn() }),
}));

jest.mock("../../apps/order-service/src/controllers/order/shared", () => ({
  __esModule: true,
  stripe: { paymentIntents: { retrieve: jest.fn(async () => ({ status: "canceled" })), cancel: jest.fn() } },
}));

jest.mock("../../apps/order-service/src/utils/stock-reservation", () => ({
  __esModule: true,
  releaseReservation: jest.fn(),
  RESERVATION_MS: 15 * 60 * 1000,
}));

import { readFileSync } from "node:fs";
import { join } from "node:path";
import ejs from "ejs";
import prisma from "@packages/libs/prisma";
import { sendEmail } from "@packages/mail";
import "../../apps/order-service/src/jobs/order-lifecycle.job";

const orders = prisma.orders as unknown as { findMany: jest.Mock; updateMany: jest.Mock };
const products = prisma.products as unknown as { findMany: jest.Mock };
const carts = prisma.abandoned_carts as unknown as { findUnique: jest.Mock; upsert: jest.Mock };
const mail = sendEmail as unknown as jest.Mock;

type Row = {
  id: string;
  title: string;
  images: { url: string }[];
  status: string;
  stock: number;
  isDeleted?: boolean;
};

// Prisma's matching for the arms a products filter can carry here, so the read
// answers what the database would answer. An arm this does not model throws
// instead of returning every row: a filter that grew a clause the fake cannot
// see would otherwise pass by matching nothing of what it was written for.
const matches = (where: any, row: Row): boolean => {
  if (!where) return true;
  return Object.entries(where).every(([key, clause]: [string, any]) => {
    if (key === "AND") return clause.every((arm: any) => matches(arm, row));
    if (key === "OR") return clause.some((arm: any) => matches(arm, row));
    if (key === "id") {
      if (clause && typeof clause === "object" && "in" in clause) return clause.in.includes(row.id);
      return row.id === clause;
    }
    if (key === "status") return row.status === clause;
    if (key === "isDeleted") {
      if (clause && typeof clause === "object" && "not" in clause) return row.isDeleted !== undefined && row.isDeleted !== clause.not;
      if (clause && typeof clause === "object" && "isSet" in clause) {
        return (row.isDeleted !== undefined) === clause.isSet;
      }
      return row.isDeleted === clause;
    }
    if (key === "stock") {
      if (clause && typeof clause === "object" && "gt" in clause) return row.stock > clause.gt;
      return row.stock === clause;
    }
    throw new Error(`this fake does not model the "${key}" arm of a products filter`);
  });
};

const MUG = "product-mug";
const LAMP = "product-lamp";

const catalogue = (): Row[] => [
  {
    id: MUG,
    title: "Handmade mug",
    images: [{ url: "https://cdn.test/mug.jpg" }],
    status: "Active",
    stock: 4,
    isDeleted: false,
  },
  {
    // Soft-deleted, which is what a product a buyer already ordered can become:
    // the row is kept for the order's record and is never hard-deleted.
    id: LAMP,
    title: "Pink table lamp",
    images: [{ url: "https://cdn.test/lamp.jpg" }],
    status: "Active",
    stock: 2,
    isDeleted: true,
  },
];

const line = (productId: string, price: number, quantity = 1) => ({ productId, price, quantity });

// One abandoned order holding a buyable mug at 250 twice and the deleted lamp at
// 400 once, so the order's own total is 900 and the cart the mail may show is 500.
const abandonedOrder = (items: any[], total = 900) => ({
  id: "order-1",
  userId: "buyer-1",
  status: "abandoned",
  total,
  paymentIntentId: null,
  recoveryEmailAttempts: 0,
  recoveryEmailLastAttemptAt: null,
  items,
  user: { id: "buyer-1", name: "Zeyad", email: "buyer@example.test" },
});

const runSweep = () => {
  const handler = mockHandlers["order-recovery-emails"];
  expect(typeof handler).toBe("function");
  return handler();
};

const sentMail = () => {
  expect(mail).toHaveBeenCalledTimes(1);
  const [to, , template, data] = mail.mock.calls[0];
  return { to, template, data };
};

beforeEach(() => {
  jest.clearAllMocks();
  // Explicit as well as inherited: `jest.clearAllMocks()` does empty this one too (measured - the
  // refusal case sees two calls, both its own), but a shared mock whose emptiness depends on a
  // global's scope is one config change away from accumulating calls, and a `toHaveBeenCalledWith`
  // over an accumulating log passes on an earlier case's call.
  mockLogInfo.mockClear();
  orders.updateMany.mockResolvedValue({ count: 1 });
  carts.findUnique.mockResolvedValue(null);
  carts.upsert.mockResolvedValue({});
  mail.mockResolvedValue(true);
  products.findMany.mockImplementation(async ({ where }: any) =>
    catalogue()
      .filter((row) => matches(where, row))
      .map(({ id, title, images }) => ({ id, title, images })),
  );
});

describe("the recovery mail's lines", () => {
  it("leaves out a line whose product was deleted, and quotes the lines it shows", async () => {
    orders.findMany.mockResolvedValue([abandonedOrder([line(MUG, 250, 2), line(LAMP, 400)])]);

    await runSweep();

    const { to, template, data } = sentMail();
    expect(to).toBe("buyer@example.test");
    expect(template).toBe("abandoned-cart");
    expect(data.cartItems).toEqual([
      { name: "Handmade mug", image: "https://cdn.test/mug.jpg", quantity: 2, price: 250 },
    ]);
    // The cart reminder's answer for the same cart: the lamp is not in the mail,
    // so the total is the mug alone rather than the order's 900.
    expect(data.totalAmount).toBe(500);
    const html = ejs.render(readFileSync(join(__dirname, "../../packages/mail/templates/abandoned-cart.ejs"), "utf8"), data);
    expect(html).toContain('<div class="total-amount">500.00 EGP</div>');
    expect(html).not.toContain("Pink table lamp");
  });

  it("leaves out a line whose product is no longer published", async () => {
    products.findMany.mockImplementation(async ({ where }: any) => {
      const rows = catalogue().map((row) => (row.id === LAMP ? { ...row, status: "Draft", isDeleted: false } : row));
      return rows.filter((row) => matches(where, row)).map(({ id, title, images }) => ({ id, title, images }));
    });
    orders.findMany.mockResolvedValue([abandonedOrder([line(MUG, 250, 2), line(LAMP, 400)])]);

    await runSweep();

    const { data } = sentMail();
    expect(data.cartItems).toHaveLength(1);
    expect(data.totalAmount).toBe(500);
  });

  it("leaves out a line whose product is sold out", async () => {
    products.findMany.mockImplementation(async ({ where }: any) => {
      const rows = catalogue().map((row) => (row.id === LAMP ? { ...row, stock: 0, isDeleted: false } : row));
      return rows.filter((row) => matches(where, row)).map(({ id, title, images }) => ({ id, title, images }));
    });
    orders.findMany.mockResolvedValue([abandonedOrder([line(MUG, 250, 2), line(LAMP, 400)])]);

    await runSweep();

    const { data } = sentMail();
    expect(data.cartItems).toHaveLength(1);
    expect(data.totalAmount).toBe(500);
  });

  it("leaves out a line whose product row is gone instead of naming it 'Product'", async () => {
    orders.findMany.mockResolvedValue([abandonedOrder([line(MUG, 250, 2), line("product-gone", 400)])]);

    await runSweep();

    const { data } = sentMail();
    expect(data.cartItems).toEqual([
      { name: "Handmade mug", image: "https://cdn.test/mug.jpg", quantity: 2, price: 250 },
    ]);
    expect(JSON.stringify(data)).not.toContain("Product");
  });

  it("sends nothing at all when no line is still buyable", async () => {
    orders.findMany.mockResolvedValue([abandonedOrder([line(LAMP, 400)], 400)]);

    await runSweep();

    expect(mail).not.toHaveBeenCalled();
  });


  it("refuses to defer a cart that moved since the page was read, and says so", async () => {
    // The skip write is a compare-and-set: `updatedAt: order.updatedAt` sits in the where beside the
    // recovery-page filter, so an order that moved between the page read and this write refuses
    // instead of stamping a deferral onto a row it no longer describes. The refusal branch had no
    // case anywhere - the integration case never moves an order mid-tick - so dropping the CAS term
    // changed nothing any test could see, which is the row's finding.
    const asRead = new Date("2026-12-01T10:00:00Z");
    orders.findMany.mockResolvedValue([{ ...abandonedOrder([line(LAMP, 400)], 400), updatedAt: asRead }]);
    orders.updateMany.mockResolvedValue({ count: 0 });

    await runSweep();

    // Nothing is sent for a cart with no buyable line, before or after the refusal.
    expect(mail).not.toHaveBeenCalled();
    // The write carried the row's own updatedAt: the term that makes it a compare-and-set rather
    // than a write against whatever the row is now.
    const defer = orders.updateMany.mock.calls
      .map((call: any[]) => call[0])
      .find((arg: any) => arg.data?.recoveryEmailUnavailableAt);
    expect(defer.where).toMatchObject({ id: "order-1", updatedAt: asRead });
    // And the refusal is said out loud, with the reason a person needs: the page it was read from
    // no longer matches.
    const refusals = mockLogInfo.mock.calls.filter((call: any[]) =>
      String(call[0]).includes("Did not defer recovery email for order order-1"),
    );
    expect(refusals).toHaveLength(1);
    expect(mockLogInfo).toHaveBeenCalledWith(
      expect.stringContaining("Did not defer recovery email for order order-1"),
    );
    expect(mockLogInfo).toHaveBeenCalledWith(
      expect.stringContaining("no longer matches the recovery page as read"),
    );
  });

  it("leaves a cart where every line is still buyable exactly as it was", async () => {
    orders.findMany.mockResolvedValue([abandonedOrder([line(MUG, 250, 2)], 450)]);

    await runSweep();

    const { data } = sentMail();
    expect(data.cartItems).toEqual([
      { name: "Handmade mug", image: "https://cdn.test/mug.jpg", quantity: 2, price: 250 },
    ]);
    expect(data.totalAmount).toBe(450); // Keep the original checkout discount when no lines change.
  });
});
