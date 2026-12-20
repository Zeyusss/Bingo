import { randomBytes } from "node:crypto";
import type { PrismaClient } from "@prisma/client";
import { sendEmail } from "@packages/mail";

// Drive the registered sender on real Prisma/Mongo. Do not start cron, Redis,
// Stripe, or SMTP; none of those decides which orders reach the sender.
const mockHandlers = new Map<string, () => Promise<unknown>>();
jest.mock("@packages/libs/lifecycle", () => ({
  scheduleJob: (name: string, _schedule: string, handler: () => Promise<unknown>) => {
    mockHandlers.set(name, handler);
    return { stop: jest.fn(), start: jest.fn() };
  },
}));
jest.mock("@packages/libs/cron-lock", () => ({ acquireCronLock: async () => true }));
jest.mock("@packages/libs/job-runs", () => ({ recordJobRun: async () => undefined }));
jest.mock("@packages/mail", () => ({ sendEmail: jest.fn(async () => true) }));
jest.mock("@packages/utils/unsubscribe-token", () => ({ unsubscribeUrlFor: () => "https://bingo.test/unsubscribe" }));
jest.mock("@packages/libs/logs/structured-logger", () => ({
  createLogger: () => ({ info: jest.fn(), warning: jest.fn(), error: jest.fn(), debug: jest.fn() }),
}));
jest.mock("../../apps/order-service/src/controllers/order/shared", () => ({ stripe: {} }));

const { assertTestDatabase } = require("../support/test-database");
const id = () => randomBytes(12).toString("hex");
const shopId = id();
const start = Date.now();
const halfHour = 30 * 60 * 1000;
const day = 48 * halfHour;
const buyerEmails = Array.from({ length: 53 }, (_, n) => `${shopId}-${n}@example.test`);
const productIds = Array.from({ length: 3 }, id);
let db: PrismaClient;

beforeAll(() => {
  const url = process.env.MONGO_TEST_URL ?? process.env.DATABASE_URL;
  assertTestDatabase(url, "recovery email page");
  process.env.DATABASE_URL = url;
  db = require("@packages/libs/prisma").default;
  require("../../apps/order-service/src/jobs/order-lifecycle.job");
});

afterAll(async () => {
  jest.restoreAllMocks();
  if (!db) return;
  const buyers = await db.users.findMany({ where: { email: { in: buyerEmails } }, select: { id: true } });
  const buyerIds = buyers.map(({ id }) => id);
  await db.abandoned_carts.deleteMany({ where: { userId: { in: buyerIds } } });
  const orders = await db.orders.findMany({ where: { shopId }, select: { id: true } });
  await db.order_items.deleteMany({ where: { orderId: { in: orders.map(({ id }) => id) } } });
  await db.orders.deleteMany({ where: { shopId } });
  await db.products.deleteMany({ where: { id: { in: productIds } } });
  await db.users.deleteMany({ where: { id: { in: buyerIds } } });
  // The client this file opened is closed before the next file builds its own: Jest resets the
  // module registry per file, so an un-disconnected client is a pool that outlives its spec and
  // shows up as a timeout somewhere else.
  await db.$disconnect();
});

it("gets past a page of unavailable orders, then mails a restocked order only after the retry window", async () => {
  const buyers = buyerEmails.map((email) => ({ id: id(), name: "Buyer", email, password: "unused" }));
  const oldest = start - 8 * halfHour;
  const orders = buyers.map(({ id: userId }, n) => ({
    id: id(), shopId, userId, sessionId: id(), status: "abandoned", total: 250, updatedAt: new Date(n === 52 ? start + day - 2 * halfHour - 500 : oldest + n * 1000),
  }));
  // The first product is sold out, the second soft-deleted, and the last buyable.
  await db.products.createMany({ data: productIds.map((productId, n) => ({
    id: productId, shopId, title: "Mug", slug: productId, status: "Active", stock: n === 0 ? 0 : 2,
    isDeleted: n === 1, regular_price: 250, category: "Home", subCategory: "Mugs",
    short_description: "Mug", detailed_description: "A mug", custom_properties: {},
  })) });
  await db.users.createMany({ data: buyers });
  await db.orders.createMany({ data: orders });
  await db.order_items.createMany({ data: orders.map(({ id: orderId }, n) => ({
    orderId, productId: productIds[n === 0 ? 0 : n >= 51 ? 2 : 1], price: 250, quantity: 1,
  })) });

  const tick = mockHandlers.get("order-recovery-emails");
  if (!tick) throw new Error("Recovery sender was not registered");
  const clock = jest.spyOn(Date, "now").mockReturnValue(start);
  const testMail = jest.mocked(sendEmail);
  await tick();
  expect(testMail).not.toHaveBeenCalled();
  const skipped = await db.orders.findUniqueOrThrow({ where: { id: orders[0].id } });
  expect(skipped.updatedAt).toEqual(orders[0].updatedAt);
  expect(skipped.recoveryEmailSentAt).toBeNull();
  expect(skipped.recoveryEmailAttempts).toBeNull();

  clock.mockReturnValue(start + halfHour);
  await tick();
  expect(testMail.mock.calls.map(([to]) => to)).toEqual([buyerEmails[51]]);

  await db.products.updateMany({ where: { id: productIds[0] }, data: { stock: 2 } });
  clock.mockReturnValue(start + day - 1000);
  await tick();
  expect(testMail.mock.calls.map(([to]) => to)).toEqual([buyerEmails[51]]);

  // The last order first becomes due on this tick. The 50 expired skips
  // must not take the whole page, even though all are older.
  clock.mockReturnValue(start + day);
  await tick();
  expect(testMail.mock.calls.map(([to]) => to)).toEqual([buyerEmails[51], buyerEmails[52], buyerEmails[0]]);
  expect(testMail.mock.calls[2][3]).toMatchObject({ totalAmount: 250 });
});
