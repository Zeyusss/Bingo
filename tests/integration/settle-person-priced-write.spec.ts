/**
 * #2395's settlement write, against a real client and a real replica set.
 *
 * The cut admits a person-priced row with no `refundStatus` to the settle route's gate, and the write
 * that records the payout claims the column's ABSENCE (`{ refundStatus: { isSet: false } }`) beside
 * the source and the figures it priced from. A double cannot answer the three questions that matter
 * here: whether "absent" and "explicit null" are different rows to this client, whether the
 * compare-and-set refuses when the row moves between the read and the write, and whether a refusal
 * writes nothing at all.
 *
 * The provider is stubbed so no request leaves the process and no payout is possible: the route's own
 * read answers `none`, and `processRefund` throws if the settle path ever tries to send a refund.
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
jest.mock("../../apps/order-service/src/utils/processRefund", () => {
  const actual = jest.requireActual("../../apps/order-service/src/utils/processRefund");
  return {
    ...actual,
    refundAtProvider: jest.fn(async () => ({ state: "none", refundIds: [] })),
    processRefund: jest.fn(async () => {
      throw new Error("the settle route must not call processRefund");
    }),
    refundAlreadyIssued: jest.fn(async () => ({ state: "not-issued" })),
  };
});

const { assertTestDatabase } = require("../support/test-database");

jest.setTimeout(180000);

let prisma: any;
let settleManualOrderRefund: any;

const makeRes = () => {
  const res: any = {};
  res.status = jest.fn().mockReturnValue(res);
  res.json = jest.fn().mockReturnValue(res);
  return res;
};

const raw = (command: any) => prisma.$runCommandRaw(command);

/** Raw insert, so a row with no `refundStatus` key at all can exist. */
const seedOrder = async (id: string, doc: Record<string, unknown>) => {
  await raw({
    insert: "orders",
    documents: [
      {
        _id: { $oid: id }, stateVersion: 0,
        status: "Paid",
        isDeleted: false,
        total: 400,
        userId: "0123456789abcdef0123c001",
        shopId: "0123456789abcdef0123c002",
        // The sale. The ledger dates a release from it, so an order with no sale date cannot be
        // dated at all - and the writer's own read refuses a null `createdAt` rather than guessing
        // one. Every real order carries it; these raw inserts have to as well.
        createdAt: { $date: "2026-11-18T10:00:00Z" },
        ...doc,
      },
    ],
  });
};

const orderDoc = async (id: string) =>
  (await raw({ find: "orders", filter: { _id: { $oid: id } }, limit: 1 })).cursor.firstBatch[0] as any;

const ledgerCount = (orderId: string) => prisma.ledger_entries.count({ where: { orderId } });

const settle = async (orderId: string, body: Record<string, unknown> = { reference: "vodafone-1" }) => {
  const req: any = { params: { orderId }, user: { id: "admin-1" }, body };
  const res = makeRes();
  const next = jest.fn();
  const answered = await Promise.race([
    Promise.resolve(settleManualOrderRefund(req, res, next)).then(() => "answered" as const),
    new Promise((resolve) => setTimeout(() => resolve("no answer in 4s" as const), 4000)),
  ]);
  return { res, next, answered };
};

beforeAll(async () => {
  const url = process.env.MONGO_TEST_URL ?? "";
  if (!url) throw new Error("MONGO_TEST_URL is not set: run npm run test:integration:mongo");
  assertTestDatabase(url, "tests/integration/settle-person-priced-write.spec.ts");
  // The route reads the client singleton, and the singleton resolves DATABASE_URL when it is first
  // loaded - so the module is required here, after the URL is in the environment, not imported.
  process.env.DATABASE_URL = url;
  prisma = require("@packages/libs/prisma").default;
  await prisma.$connect();
  ({ settleManualOrderRefund } = require("../../apps/order-service/src/controllers/order/orders"));
});

afterAll(async () => {
  await prisma?.$disconnect();
});

const PERSON_PRICED = {
  refundOwedMinor: 5000,
  refundOwedSource: "person",
  refundSettledBaseMinor: 0,
  refundedMinor: 0,
  refundSettledMinor: 0,
  paymentMethod: "Credit Card",
  paymentIntentId: "pi_person_1",
};

it("records the payout once on an absent-status person-priced row, and refuses the second click", async () => {
  const id = "0123456789abcdef0123a001";
  await seedOrder(id, { ...PERSON_PRICED });

  const first = await settle(id);
  expect(first.answered).toBe("answered");
  expect(first.next).not.toHaveBeenCalled();
  expect(first.res.status).toHaveBeenCalledWith(200);
  expect(await ledgerCount(id)).toBe(1);

  const after = await orderDoc(id);
  expect(after.refundStatus).toBe("refunded");
  expect(after.refundOwedMinor ?? null).toBeNull();

  // The second click: the row now carries "refunded", so the gate refuses it and nothing else is
  // recorded. This is the duplicate-recording half, on the real client.
  const second = await settle(id);
  expect(second.res.status).toHaveBeenCalledWith(409);
  expect(await ledgerCount(id)).toBe(1);
});

it("refuses an explicit null status, and it is the write that refuses it", async () => {
  // The safety claim is that the write asks for the column's ABSENCE (`{ refundStatus: { isSet:
  // false } }`), which is a different row from an explicit null. The gate cannot tell them apart - it
  // reads the status as a string and "" is both - so this row is admitted and then the write matches
  // nothing. Nothing is recorded, which is the money question.
  //
  // The sentence is not the ideal one and is recorded rather than papered over: "changed while you
  // were looking at it" is untrue on this row, because nothing changed between the read and the
  // write. The person is told to reload, and reloading shows the same row.
  const id = "0123456789abcdef0123a002";
  await seedOrder(id, { ...PERSON_PRICED, refundStatus: null });

  const { res } = await settle(id);

  expect(res.status).toHaveBeenCalledWith(409);
  expect(String(res.json.mock.calls[0][0].message)).toContain("changed while you were looking at it");
  expect(await ledgerCount(id)).toBe(0);
  const after = await orderDoc(id);
  expect(after.refundStatus).toBeNull();
  expect(after.refundOwedMinor).toBe(5000);
});

it("refuses a fresh pending row, which is the job's and not a person's", async () => {
  const id = "0123456789abcdef0123a003";
  await seedOrder(id, { ...PERSON_PRICED, refundStatus: "pending", refundAttempts: 0 });

  const { res } = await settle(id);

  expect(res.status).toHaveBeenCalledWith(409);
  expect(String(res.json.mock.calls[0][0].message)).toContain("still retrying");
  expect(await ledgerCount(id)).toBe(0);
});

it("still records a manual row through its own path", async () => {
  const id = "0123456789abcdef0123a004";
  await seedOrder(id, { ...PERSON_PRICED, refundStatus: "manual" });

  const { res } = await settle(id);

  expect(res.status).toHaveBeenCalledWith(200);
  expect(await ledgerCount(id)).toBe(1);
});

const staleCases: Array<[string, Record<string, unknown>]> = [
  ["the source moves", { refundOwedSource: "cap" }],
  ["the figure moves", { refundOwedMinor: 9000 }],
  ["a status lands", { refundStatus: "manual" }],
];

staleCases.forEach(([what, competingWrite], index) => {
  it(`refuses the write when ${what} between the read and the write, and records nothing`, async () => {
    const id = `0123456789abcdef0123b00${index}`;
    await seedOrder(id, { ...PERSON_PRICED });

    // The seam: the route reads the order, decides, and only then opens its transaction. This lands a
    // competing write in that gap, through the same client, so the compare-and-set is tested against a
    // row that really moved rather than against a fixture that was always wrong.
    const realTransaction = prisma.$transaction.bind(prisma);
    let injected = false;
    prisma.$transaction = async (fn: any, ...rest: any[]) => {
      if (!injected) {
        injected = true;
        await raw({
          update: "orders",
          updates: [{ q: { _id: { $oid: id } }, u: { $set: competingWrite } }],
        });
      }
      return realTransaction(fn, ...rest);
    };
    try {
      const { res } = await settle(id);
      expect(res.status).toHaveBeenCalledWith(409);
      expect(String(res.json.mock.calls[0][0].message)).toContain("changed while you were looking at it");
      // Nothing was recorded on the refusal: no ledger row, no settled marker, no status.
      expect(await ledgerCount(id)).toBe(0);
      const after = await orderDoc(id);
      expect(after.refundStatus).not.toBe("refunded");
      expect(after.refundSettledMinor ?? 0).toBe(0);
    } finally {
      prisma.$transaction = realTransaction;
    }
  });
});
