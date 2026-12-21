/**
 * The queue's fifth arm, driven through the real handler against a real client.
 *
 * The arm adds an exclusion clause to an object literal, and the shape that clause must not take is an
 * array spread into that literal: `...(ids.length ? [{ id: { notIn: ids } }] : [])` adds a key `"0"` to
 * the filter rather than a clause, and Prisma refuses the whole `where` with "Unknown argument `0`" -
 * a 500 on every admin call to the refund queue, gated on an unrelated case having refused a refund.
 * A unit case that reads the filter as a string cannot see that, because the string looks right.
 *
 * So this spec drives `getRefundsNeedingAttention` itself, with a refused case present in the database,
 * and asks the client whether it accepts the filter. The refused case is not decoration: it is what
 * makes the exclusion clause appear at all, which is why an empty database would pass on the broken
 * shape.
 */
process.env.STRIPE_SECRET_KEY = process.env.STRIPE_SECRET_KEY ?? "sk_test_dummy";

jest.mock("@packages/mail", () => ({ sendEmail: jest.fn(async () => ({})) }));
jest.mock("@packages/libs/logs/structured-logger", () => {
  const logger = { info: jest.fn(), warning: jest.fn(), error: jest.fn(), debug: jest.fn() };
  return { createLogger: () => logger };
});
jest.mock("@packages/libs/redis", () => ({
  __esModule: true,
  default: {
    get: jest.fn(async () => null),
    set: jest.fn(async () => "OK"),
    del: jest.fn(async () => 1),
    incr: jest.fn(async () => 1),
    expire: jest.fn(async () => 1),
    on: jest.fn(),
    quit: jest.fn(async () => "OK"),
    status: "ready",
  },
}));

const { assertTestDatabase } = require("../support/test-database");

jest.setTimeout(180000);

let prisma: any;
let getRefundsNeedingAttention: any;

const raw = (command: any) => prisma.$runCommandRaw(command);

const USER = "0123456789abcdef0123d001";
const SHOP = "0123456789abcdef0123d002";

const seedOrder = async (id: string, doc: Record<string, unknown>) => {
  await raw({
    insert: "orders",
    documents: [
      { _id: { $oid: id }, stateVersion: 0, status: "Paid", isDeleted: false, total: 400, userId: USER, shopId: SHOP, createdAt: { $date: new Date("2026-12-01T09:00:00.000Z").toISOString() }, updatedAt: { $date: new Date("2026-12-01T09:00:00.000Z").toISOString() }, ...doc },
    ],
  });
};

const seedRefusedCase = async (caseId: string, orderId: string) => {
  await raw({
    insert: "order_cases",
    documents: [
      {
        _id: { $oid: caseId },
        orderId,
        status: "decided",
        decisionOutcome: "no_refund",
        decisionAmountMinor: 0,
        decidedAt: { $date: new Date("2026-12-01T09:00:00.000Z").toISOString() },
        createdAt: { $date: new Date("2026-12-01T09:00:00.000Z").toISOString() },
        updatedAt: { $date: new Date("2026-12-01T09:00:00.000Z").toISOString() },
      },
    ],
  });
};

const makeRes = () => {
  const res: any = {};
  res.status = jest.fn().mockReturnValue(res);
  res.json = jest.fn().mockReturnValue(res);
  return res;
};

const callQueue = async () => {
  const req: any = { query: {} };
  const res = makeRes();
  const next = jest.fn();
  await getRefundsNeedingAttention(req, res, next);
  return { res, next };
};

beforeAll(async () => {
  const url = process.env.MONGO_TEST_URL ?? "";
  if (!url) throw new Error("MONGO_TEST_URL is not set: run npm run test:integration:mongo");
  assertTestDatabase(url, "tests/integration/refund-queue-person-priced-arm.spec.ts");
  process.env.DATABASE_URL = url;
  prisma = require("@packages/libs/prisma").default;
  await prisma.$connect();
  // The queue's select pulls the order's user and shop as relations, so a seeded order without them
  // makes the client throw rather than return a row with a null relation.
  const at = { $date: new Date("2026-12-01T09:00:00.000Z").toISOString() };
  await raw({
    insert: "shops",
    documents: [{ _id: { $oid: SHOP }, name: "Shop", isDeleted: false, createdAt: at, updatedAt: at }],
  });
  await raw({
    insert: "users",
    documents: [{ _id: { $oid: USER }, name: "Buyer", email: "buyer@example.test", createdAt: at, updatedAt: at }],
  });
  ({ getRefundsNeedingAttention } = require("../../apps/order-service/src/controllers/order"));
});

afterAll(async () => {
  await prisma?.$disconnect();
});

it("lists a person-priced row with a refused case present, which is the filter Prisma must accept", async () => {
  const pricedOrder = "0123456789abcdef0123e001";
  const refusedOrder = "0123456789abcdef0123e002";
  const plainOrder = "0123456789abcdef0123e003";

  await seedOrder(pricedOrder, {
    refundOwedMinor: 5000,
    refundOwedSource: "person",
    refundSettledBaseMinor: 0,
    refundedMinor: 0,
    refundSettledMinor: 0,
    paymentMethod: "Credit Card",
    paymentIntentId: "pi_person_queue_1",
  });
  // An order a case decided owes nothing: it is the reason the arm carries an exclusion at all.
  await seedOrder(refusedOrder, { refundOwedMinor: 5000, refundOwedSource: "person" });
  await seedRefusedCase("0123456789abcdef0123f001", refusedOrder);
  await seedOrder(plainOrder, { refundedMinor: 0 });

  const { res, next } = await callQueue();

  // The client's own verdict on the filter: a broken clause is a 500 here, not a shorter list.
  expect(next).not.toHaveBeenCalled();
  expect(res.status).toHaveBeenCalledWith(200);

  const body = res.json.mock.calls[0][0];
  const ids = body.orders.map((row: any) => row.id);
  expect(ids).toContain(pricedOrder);
  // And the exclusion did its job: the refused order is not listed.
  expect(ids).not.toContain(refusedOrder);

  const row = body.orders.find((r: any) => r.id === pricedOrder);
  expect(row.settleKind).toBe("settle_person_priced");
  expect(row.canSettle).toBe(true);
  expect(row.refundOwedSource).toBe("person");
});
