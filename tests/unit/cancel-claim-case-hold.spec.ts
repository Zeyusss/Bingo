import { asTransactionHandle, asTransactionClient } from "../helpers/interactive-transaction-fixture";
// Row 1470: a case opening between the hold read and the cancel claim refunds the
// order twice.
//
// The cancel route reads `caseHoldsTheMoney(order)` and then, in a transaction, claims
// the row on its status, its delivery step, the absence of a refund status and the
// chargeback-loss shape. The claim never asked the question the read had just asked,
// so an order whose money a case took between the two moments still matched: the order
// was cancelled and refunded under `order-refund-<orderId>` while the case refunds
// under `case-refund-<caseId>`, and neither key dedupes the other. A reopen is the
// cleanest way in - it re-freezes the order and leaves no refund status behind - but any
// case that opens inside the window does it.
//
// These cases are written against the row the claim actually reaches, not against the
// clause's spelling. The fake below evaluates the where document the way Mongo would
// (equality, null-or-absent, `isSet`, `not`, `in`, the comparisons, AND/OR/NOT), and
// throws on a condition it does not know, so a clause added later cannot pass here by
// being ignored. A test that only pattern-matched `unset("refundStatus")` would red a
// correct rewrite; a test that ignored what it did not recognise would pass a broken one.
//
// What this file pins, and what it does not, is stated at the bottom of the file.
jest.mock("stripe", () => class StripeMock {}, { virtual: true });
jest.mock("@packages/libs/redis", () => ({
  __esModule: true,
  default: {
    // The step-up marker this session wrote when a code was entered, and it is recent: the
    // money route's guard passes here, so each case reaches the refusal it was written for
    // rather than stopping at the second factor. The guard's own refusal is proven in
    // admin-step-up-guard.spec.ts and on the real routes in admin-step-up-reconciliation.spec.ts.
    get: jest.fn(async (key: string) =>
      String(key).startsWith("recent-admin-mfa:") ? new Date().toISOString() : null,
    ),
    del: jest.fn(),
    set: jest.fn(),
    incr: jest.fn().mockResolvedValue(1),
    pexpire: jest.fn().mockResolvedValue(1),
    pttl: jest.fn().mockResolvedValue(60_000),
    decr: jest.fn().mockResolvedValue(0),
  },
}));
jest.mock("@packages/libs/logs/structured-logger", () => ({
  createLogger: () => ({ info: jest.fn(), warning: jest.fn(), error: jest.fn(), debug: jest.fn() }),
}));
jest.mock("@packages/mail", () => ({ sendEmail: jest.fn() }));

// The raw command this file starts from. Named rather than written inline because the cases reassign
// it - `makeRow` reseeds it to the row it just built - and an assignment like that is global: the
// afterEach puts this value back, which is the only thing standing between one case's seed and the
// next case's read.
const defaultRawCommand = require("../helpers/raw-command").rawCommandDouble({ "64b7f0f0f0f0f0f0f0f0f0f0": 1 });

const tx = asTransactionClient(asTransactionClient(asTransactionHandle({
  $runCommandRaw: defaultRawCommand,
  order_events: { findMany: jest.fn(async () => []), findUnique: jest.fn().mockResolvedValue(null), create: jest.fn(async (args: any) => args?.data ?? {}) },
  orders: { updateMany: jest.fn() , findUnique: jest.fn(async () => ({ stateVersion: 1 })) },
  help_requests: { updateMany: jest.fn() },
  order_cases: { aggregateRaw: jest.fn(async () => []), findMany: jest.fn().mockResolvedValue([]), create: jest.fn(), update: jest.fn(), updateMany: jest.fn() },
  case_events: { create: jest.fn() },
  users: { findFirst: jest.fn() },
  products: { update: jest.fn(), updateMany: jest.fn().mockResolvedValue({ count: 1 }) },
  coupon_redemptions: {
    findMany: jest.fn().mockResolvedValue([]),
    deleteMany: jest.fn().mockResolvedValue({ count: 0 }),
    create: jest.fn().mockResolvedValue({}),
  },
  discount_codes: { updateMany: jest.fn().mockResolvedValue({ count: 1 }), findUnique: jest.fn() },
  coupon_user_usage: { updateMany: jest.fn().mockResolvedValue({ count: 1 }) },

  ledger_entries: { findFirst: jest.fn().mockResolvedValue(null) },})));
// Every case in this file shares one client, so the raw command is put back after each of them rather
// than only inside the describe that needed it first. `makeRow` puts the store where the row it just
// built is, and that is a property on the client rather than a mock: nothing resets it, so a case that
// does not build its row inherits the last row another case did build and computes a version from a row
// it never wrote. In an afterEach rather than at the end of a body, because the red path skips a tail.
afterEach(() => {
  tx.$runCommandRaw = defaultRawCommand;
});

jest.mock("@packages/libs/prisma", () => ({
  __esModule: true,
  default: {
    $transaction: jest.fn((fn: any) => fn(require("../helpers/interactive-transaction-fixture").asTransactionClient(asTransactionClient(asTransactionHandle(tx))))),
    order_events: { findMany: jest.fn(async () => []), findUnique: jest.fn().mockResolvedValue(null), create: jest.fn(async (args: any) => args?.data ?? {}) },
    orders: { findUnique: jest.fn(), update: jest.fn().mockResolvedValue({}) },
    // Row 221: the case window reads the order's lines and their products' windows. This
    // fixture is written without lines, so both reads answer nothing and the resolver
    // answers the schema's ceiling - which is the same window every one of these cases
    // saw before the window was read at all, since none of them is about the deadline.
    order_items: { findMany: jest.fn(async () => []) },
    products: { findMany: jest.fn(async () => []) },
    help_requests: { findFirst: jest.fn(), updateMany: jest.fn() },
    // The gates read the ids of every case on the order against both types the column holds
    // before they ask for rows, so the double answers that pipeline as empty: this fixture's
    // orders have no case, which is what makes the cancel claim the only thing that refuses.
    order_cases: {
      aggregateRaw: jest.fn(async () => []),
      findMany: jest.fn().mockResolvedValue([]),
      findFirst: jest.fn(),
      create: jest.fn(),
      update: jest.fn(),
      updateMany: jest.fn(),
    },
    case_events: { create: jest.fn() },
    shops: { findUnique: jest.fn().mockResolvedValue({ sellerId: "seller-1", name: "shop" }) },
    users: { findFirst: jest.fn().mockResolvedValue({ id: "admin-1" }) },
    notifications: { create: jest.fn().mockResolvedValue({}) },
    audit_logs: { create: jest.fn().mockResolvedValue({}) },

    ledger_entries: { findFirst: jest.fn().mockResolvedValue(null) },},
}));
const processRefund = jest.fn();
const refundAlreadyIssued = jest.fn();
jest.mock("../../apps/order-service/src/utils/processRefund", () => ({
  processRefund: (...a: any[]) => processRefund(...a),
  refundAlreadyIssued: (...a: any[]) => refundAlreadyIssued(...a),
  refundStateAtProvider: jest.fn().mockResolvedValue("succeeded"),
}));

const asAdmin = (req: any, _res: any, next: any) => {
  // The case routes are the buyer's, so a spec that drives one asks for the buyer.
  if (req.headers?.["x-test-buyer"]) {
    req.role = "user";
    req.user = { id: "buyer-1", role: "user" };
    next();
    return;
  }
  req.role = "admin";
  req.user = { id: "admin-1", role: "admin" };
  next();
};
jest.mock("@packages/middleware/isAuthenticatedFresh", () => ({ __esModule: true, default: asAdmin }));
jest.mock("@packages/middleware/isAuthenticated", () => ({ __esModule: true, default: asAdmin }));
jest.mock("@packages/middleware/authorizeRoles", () => ({
  isAdmin: (req: any, res: any, next: any) => asAdmin(req, res, next),
  isSeller: (_req: any, _res: any, next: any) => next(),
  hasUserAccount: (_req: any, _res: any, next: any) => next(),
}));

// The case read signs photo URLs at read time through ImageKit, which this spec does not
// exercise: mocked so the module graph does not need the image service configured.
jest.mock("@packages/libs/imagekit/case-photos", () => ({
  isStoredCasePhotoPath: (path: unknown) => typeof path === "string" && path.startsWith("/case_photos/"),
  signedCasePhotoUrl: (path: string) => `https://signed.example${path}?expires=600`,
  uploadCasePhoto: jest.fn(async () => ({ fileId: "file-1", path: "/case_photos/p1.webp" })),
  deleteCasePhoto: jest.fn(async () => true),
}));
import express from "express";
import cookieParser from "cookie-parser";
import { once } from "events";
import prisma from "@packages/libs/prisma";
import router from "../../apps/order-service/src/routes/order.routes";
import { sessionFor } from "../helpers/csrf-session";
import { cancelOrderClaim } from "../../apps/order-service/src/utils/order-cancel";
import { caseOrderHeldMessage, caseOrderRefusal } from "../../apps/order-service/src/utils/case-order-filters";
import { setFundsFrozen } from "../../apps/order-service/src/utils/case-decision";
const { resetRawCommandDoubles } = require("../helpers/raw-command");

beforeEach(() => {
  resetRawCommandDoubles();
});

const db = prisma as any;
const oid = "64b7f0f0f0f0f0f0f0f0f0f0";

/**
 * Whether a row answers a where document, the way the database would.
 *
 * Written out rather than approximated: every claim in this path is an updateMany whose
 * only defence is its where, so the fake has to be able to say "no" for the same reason
 * the database would. A condition this does not know throws instead of being ignored -
 * an ignored arm is a guard that silently stops guarding while the test stays green.
 */
const matches = (where: any, row: Record<string, any>): boolean => {
  if (where === undefined || where === null) return true;
  if (typeof where !== "object") throw new Error(`not a where document: ${JSON.stringify(where)}`);
  const present = (field: string) =>
    Object.prototype.hasOwnProperty.call(row, field) && row[field] !== null && row[field] !== undefined;
  const fieldMatches = (field: string, condition: any): boolean => {
    if (condition === null) return !present(field);
    if (typeof condition !== "object") return row[field] === condition;
    for (const [op, value] of Object.entries(condition)) {
      const actual = row[field];
      switch (op) {
        case "isSet":
          if ((value === true) !== present(field)) return false;
          break;
        case "not":
          // `not: null` means "has a value"; `not: x` means "is not x".
          if (value === null) {
            if (!present(field)) return false;
          } else if (actual === value) return false;
          break;
        case "in":
          if (!(value as any[]).includes(actual)) return false;
          break;
        case "lt":
          if (!(actual < (value as number))) return false;
          break;
        case "lte":
          if (!(actual <= (value as number))) return false;
          break;
        case "gt":
          if (!(actual > (value as number))) return false;
          break;
        case "gte":
          if (!(actual >= (value as number))) return false;
          break;
        case "equals":
          if (actual !== value) return false;
          break;
        default:
          throw new Error(`the fake does not know the condition ${op} on ${field}`);
      }
    }
    return true;
  };
  return Object.entries(where).every(([key, condition]) => {
    if (key === "AND") return (condition as any[]).every((part) => matches(part, row));
    if (key === "OR") return (condition as any[]).some((part) => matches(part, row));
    if (key === "NOT") return !matches(condition, row);
    return fieldMatches(key, condition);
  });
};

// A row that answers the claims below: the live document, plus the write that lands.
const makeRow = (fields: Record<string, any>) => {
  const row: Record<string, any> = { ...fields };
  // The raw command's store is put where this row is, every time a row is built. The writer computes
  // the version it expects from `orders.findUnique` and refuses a reply that is not that number, so a
  // double whose `findUnique` answers this row while its `$runCommandRaw` answers from a store seeded
  // somewhere else models two worlds - and the refusal it produces reads as a defect in the writer.
  // Reseeding here makes the split impossible for a case that builds its row this way, rather than
  // something each case has to remember.
  tx.$runCommandRaw = require("../helpers/raw-command").rawCommandDouble({
    [String(row.id)]: Number(row.stateVersion ?? 0),
  });
  return {
    row,
    updateMany: async ({ where, data }: any) => {
      if (!matches(where, row)) return { count: 0 };
      Object.assign(row, data);
      return { count: 1 };
    },
  };
};

const paidOrder = (extra: Record<string, any> = {}) => ({
  id: oid,
  userId: "buyer-1",
  isDeleted: false,
  status: "Paid",
  stateVersion: 1,
  total: 100,
  paymentMethod: "Credit Card",
  paymentIntentId: "pi_1",
  deliveryStatus: null,
  refundStatus: null,
  refundedMinor: 0,
  refundOwedMinor: null,
  refundNote: null,
  chargebackLostAt: null,
  chargebackLostMinor: null,
  fundsFrozenAt: null,
  openCaseId: null,
  ...extra,
});

// The case that opens inside the window, in the two marks the hold is made of. This is
// what setFundsFrozen writes: cases.ts:651 when a case opens, cases.ts:1262 when an
// admin reopens a decided one, both in the transaction that moves the case.
const openCaseOn = (row: Record<string, any>) => {
  row.fundsFrozenAt = new Date("2026-12-10T00:00:00Z");
  row.openCaseId = "case-1";
};

// A cancellation's key names a transition, and the key is built at the version the row holds inside
// the transaction that writes it (#2148), not at the version the caller read. When the log already
// carries that key, the claim is refused and the row is left exactly as it was.
//
// The fixture reaches that state the way production does: a caller reads the order at
// `stateVersion 1`, the row has moved to `5` since, and another writer's cancellation of this same
// transition is already in the log at the key the claim builds from `5` - the duplicate the courtesy
// read and the unique index exist for. The double answers by key and to nothing else: a blanket
// answer refuses the claim whatever key it builds, which is how this case passed while its own
// comment named the caller's read as the source of the key.
describe("a cancellation whose key the log already carries", () => {
  afterEach(() => {
    // The double is shared by every case in this file, and a case that leaves its own row in it
    // fails later, somewhere else, under a name that has nothing to do with the cause. In an
    // afterEach rather than the last line of the body, because an assertion that throws skips the
    // body's tail and the red path is the one a future edit takes.
    tx.orders.findUnique.mockResolvedValue({ stateVersion: 1 });
    // The log's double answers by key in the case below; left in place it would answer every later
    // case in this file with "not recorded" for a key it was never given.
    tx.order_events.findUnique.mockReset();

  });

  it("is refused, and the row keeps the status and the refund columns it had", async () => {
    const read = paidOrder({ stateVersion: 1 });
    const live = makeRow({ ...read, stateVersion: 5 });
    tx.orders.updateMany.mockImplementation(live.updateMany);
    tx.orders.findUnique.mockResolvedValue({ stateVersion: 5 });
    // The earlier cancellation, at the key the claim builds from the row it reaches: `v5`, the
    // version the row holds, not the `v1` the caller read.
    const earlierKey = `cancelled:${read.id}:from:Paid:v5`;
    tx.order_events.findUnique.mockImplementation(async ({ where }: any) =>
      where?.idempotencyKey === earlierKey ? { seq: 1 } : null,
    );

    const claimed = await cancelOrderClaim(tx, read as any, [], { unitsAlreadyReturned: false });

    expect(claimed).toBe(false);
    // And it asked the log for that key. A claim that keyed at the version the caller read would ask
    // for `v1`, miss the row above and apply - the failure #2148 closed, and the one this case reds
    // on if the writer ever goes back to it.
    const asked = tx.order_events.findUnique.mock.calls.map(([args]: any[]) => args?.where?.idempotencyKey);
    expect(asked).toContain(earlierKey);
    expect(asked).not.toContain(`cancelled:${read.id}:from:Paid:v1`);
    // The assertion that carries this case: the row did not move.
    expect(live.row.status).toBe("Paid");
    expect(live.row.refundStatus).toBeNull();
    // Not the protection, and it cannot be: a claim that applies and then fails on the version
    // reply also writes no event. It is here to say the log was not touched either.
    expect(tx.order_events.create).not.toHaveBeenCalled();
  });
});

describe("the cancellation claim against an order a case opened on", () => {
  it("loses the claim when the hold landed between the read and the write", async () => {
    // The row as the caller read it: no case, so the route's own hold check passed.
    const read = paidOrder();
    // The row the claim actually reaches: a case opened in the window.
    const live = makeRow(read);
    openCaseOn(live.row);

    tx.orders.updateMany.mockImplementation(live.updateMany);

    const claimed = await cancelOrderClaim(tx, read as any, [], { unitsAlreadyReturned: false });

    expect(claimed).toBe(false);
    expect(live.row.status).toBe("Paid");
    expect(live.row.refundStatus).toBeNull();
    // And it asked the order's decided cases before it wrote, by the order it is claiming: the
    // question this cut added, asked in the claim and not only in the route above it. The read
    // is the raw one now, so the assertion is the match it built: both types of the column, on
    // the id the caller is claiming.
    const match = tx.order_cases.aggregateRaw.mock.calls.map(([args]: any[]) => args?.pipeline?.[0]?.$match);
    expect(match).toContainEqual({ orderId: { $in: [{ $oid: read.id }, read.id] } });
  });

  it("loses the claim on the arms the expiry door passes", async () => {
    // order-expiry-decision.ts:770 - the expiry decision's own door, whose only extra
    // arm is the reconciliation stamp. The shared arms are what has to carry the hold,
    // or this door keeps the same hole.
    const read = paidOrder({ needsReconciliationAt: new Date("2026-12-09T00:00:00Z") });
    const live = makeRow(read);
    openCaseOn(live.row);
    tx.orders.updateMany.mockImplementation(live.updateMany);

    const claimed = await cancelOrderClaim(tx, read as any, [], {
      extraGuard: [{ needsReconciliationAt: { not: null } }],
      unitsAlreadyReturned: false,
      asAdmin: true,
      operatorReason: "the buyer never paid",
    });

    expect(claimed).toBe(false);
    expect(live.row.status).toBe("Paid");
  });

  it("still cancels when no case holds the order", async () => {
    // The other direction, so the guard is a guard and not a refusal of every cancel.
    const read = paidOrder();
    const live = makeRow(read);
    tx.orders.updateMany.mockImplementation(live.updateMany);

    const claimed = await cancelOrderClaim(tx, read as any, [], { unitsAlreadyReturned: false });

    expect(claimed).not.toBe(false);
    expect(live.row.status).toBe("Cancelled");
    expect(live.row.refundStatus).toBe("pending");
  });
});

describe("the routes that close an order", () => {
  const app = express();
  app.use(express.json());
  app.use(cookieParser());
  app.use("/order", router);
  let server: any;
  let base = "";

  beforeAll(async () => {
    server = app.listen(0);
    await once(server, "listening");
    base = `http://127.0.0.1:${server.address().port}`;
  });
  afterAll(() => server?.close());

  // The read hands back the row as it was at that instant; the claim reaches the row as
  // it is after the case opened. One object, snapshotted on read, is the whole window.
  const readThenOpenACase = (read: Record<string, any>) => {
    const live = makeRow(read);
    let armed = true;
    db.orders.findUnique.mockImplementation(async () => ({ ...live.row }));
    tx.orders.updateMany.mockImplementation(async (args: any) => {
      if (armed) {
        armed = false;
        openCaseOn(live.row);
      }
      return live.updateMany(args);
    });
    return live;
  };

  beforeEach(() => {
    jest.clearAllMocks();
    db.order_items.findMany.mockResolvedValue([{ productId: "p1", quantity: 2 }]);
    tx.orders.updateMany.mockReset();
    processRefund.mockResolvedValue({ refunded: true, pending: false, message: "refunded" });
    refundAlreadyIssued.mockResolvedValue(false);
  });

  it("an operator cancel sends no refund when a case opens between the read and the claim", async () => {
    const live = readThenOpenACase(paidOrder());

    const res = await fetch(`${base}/order/admin-cancel-order/${oid}`, {
      method: "POST",
      headers: { "content-type": "application/json", ...sessionFor("admin").headers },
      body: JSON.stringify({ reason: "buyer asked on WhatsApp" }),
    });

    // The money first: this is the assertion the defect is about.
    expect(processRefund).not.toHaveBeenCalled();
    expect(res.status).toBe(409);
    expect(live.row.status).toBe("Paid");
    expect(live.row.refundStatus).toBeNull();
  });

  it("a dispute resolved as cancel-refund sends no refund when a case opens in the same window", async () => {
    // The second door with this shape: orders.ts reads the hold, then claims the row on
    // the dispute stamp and the absence of a refund, and refunds the whole order outside
    // the case's key.
    const live = readThenOpenACase(
      paidOrder({ deliveryDisputedAt: new Date("2026-12-09T00:00:00Z"), deliveryStatus: "Delivered" }),
    );

    const res = await fetch(`${base}/order/resolve-delivery-dispute/${oid}`, {
      method: "POST",
      headers: { "content-type": "application/json", ...sessionFor("admin").headers },
      body: JSON.stringify({ resolution: "cancel-refund" }),
    });

    // The money first, for the same reason.
    expect(processRefund).not.toHaveBeenCalled();
    expect(res.status).toBe(409);
    expect(live.row.status).toBe("Paid");
  });

  it("a delivered resolution on an order a case holds still closes the dispute", async () => {
    // The other half of the choice the dispute arm makes: the case-hold clause is on
    // the resolution that refunds, and confirming a delivery moves no money, so it must
    // not be refused for a hold. Pinned here because the comment alone would not fail.
    const live = makeRow(
      paidOrder({ deliveryDisputedAt: new Date("2026-12-09T00:00:00Z"), deliveryStatus: "Delivered" }),
    );
    openCaseOn(live.row);
    db.orders.findUnique.mockImplementation(async () => ({ ...live.row }));
    tx.orders.updateMany.mockImplementation(live.updateMany);

    const res = await fetch(`${base}/order/resolve-delivery-dispute/${oid}`, {
      method: "POST",
      headers: { "content-type": "application/json", ...sessionFor("admin").headers },
      body: JSON.stringify({ resolution: "delivered" }),
    });

    expect(processRefund).not.toHaveBeenCalled();
    expect(live.row.status).toBe("Paid");
    expect(live.row.deliveryDisputedAt).toBeNull();
    expect(res.status).toBe(200);
  });
});

describe("the case open's claim against an order a cancel closed", () => {
  const app = express();
  app.use(express.json());
  app.use(cookieParser());
  app.use("/order", router);
  let server: any;
  let base = "";

  beforeAll(async () => {
    server = app.listen(0);
    await once(server, "listening");
    base = `http://127.0.0.1:${server.address().port}`;
  });
  afterAll(() => server?.close());

  beforeEach(() => {
    jest.clearAllMocks();
    const threeDaysAgo = new Date(Date.now() - 3 * 24 * 60 * 60 * 1000);
    db.help_requests.findFirst.mockResolvedValue({
      id: "hr-1",
      orderId: oid,
      userId: "buyer-1",
      type: "damaged",
      message: "the box arrived crushed and the screen is cracked down the left side",
      createdAt: threeDaysAgo,
      caseOpenedAt: null,
    });
    db.order_cases.findFirst.mockResolvedValue(null);
    tx.help_requests.updateMany.mockResolvedValue({ count: 1 });
    tx.order_cases.create.mockImplementation(async ({ data }: any) => ({ id: "case-1", ...data }));
    tx.order_cases.update.mockResolvedValue({});
    tx.order_cases.updateMany.mockResolvedValue({ count: 1 });
    tx.case_events.create.mockResolvedValue({});
    tx.users.findFirst.mockResolvedValue({ id: "admin-1" });
  });

  it("refuses to open a case when a cancel claimed the order after the eligibility read", async () => {
    // The order as the route reads it: Paid, no refund, no case - eligible.
    const live = makeRow(paidOrder({ userId: "buyer-1", shopId: "shop-1" }));
    db.orders.findUnique.mockImplementation(async () => ({ ...live.row }));
    let armed = true;
    tx.orders.updateMany.mockImplementation(async (args: any) => {
      if (armed) {
        armed = false;
        // The cancel's own claim, landing between the eligibility read and this write.
        Object.assign(live.row, { status: "Cancelled", refundStatus: "pending" });
      }
      return live.updateMany(args);
    });

    const res = await fetch(`${base}/order/cases`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-test-buyer": "1", ...sessionFor("user").headers },
      body: JSON.stringify({ orderId: oid, photos: [{ fileId: "f1", path: "/case_photos/p1.webp" }] }),
    });

    // No case on a cancelled, refunded order: nothing for its decision to refund.
    expect(tx.order_cases.create).not.toHaveBeenCalled();
    expect(res.status).toBe(409);
  });

  it("refuses the open when the cancel wrote only the status, as a cash cancellation does", async () => {
    // A cash-on-delivery order cancelled while Pending gets no refundStatus at all
    // (cancelOrderClaim writes the refund columns only for a Paid order), so the arm
    // that closes this has to be the status. If the clause were the absence of a
    // refund status, this row would still match and the race would survive on exactly
    // the rows a cash cancellation leaves behind.
    const live = makeRow(paidOrder({ userId: "buyer-1", shopId: "shop-1", status: "Pending", paymentMethod: "Cash on Delivery", paymentIntentId: null }));
    db.orders.findUnique.mockImplementation(async () => ({ ...live.row }));
    let armed = true;
    tx.orders.updateMany.mockImplementation(async (args: any) => {
      if (armed) {
        armed = false;
        Object.assign(live.row, { status: "Cancelled" });
      }
      return live.updateMany(args);
    });

    const res = await fetch(`${base}/order/cases`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-test-buyer": "1", ...sessionFor("user").headers },
      body: JSON.stringify({ orderId: oid, photos: [{ fileId: "f1", path: "/case_photos/p1.webp" }] }),
    });

    expect(tx.order_cases.create).not.toHaveBeenCalled();
    expect(res.status).toBe(409);
  });

  it("still opens a case when no cancel landed", async () => {
    const live = makeRow(paidOrder({ userId: "buyer-1", shopId: "shop-1" }));
    db.orders.findUnique.mockImplementation(async () => ({ ...live.row }));
    tx.orders.updateMany.mockImplementation(live.updateMany);

    const res = await fetch(`${base}/order/cases`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-test-buyer": "1", ...sessionFor("user").headers },
      body: JSON.stringify({ orderId: oid, photos: [{ fileId: "f1", path: "/case_photos/p1.webp" }] }),
    });

    expect(res.status).toBe(201);
    expect(tx.order_cases.create).toHaveBeenCalledTimes(1);
    expect(live.row.openCaseId).toBe("case-1");
  });
});

// The admin on the other end of a refused reopen is told what the order's state is,
// not handed the one reason the error used to have. Three arms, three sentences.
describe("what a refused claim on an order says", () => {
  it("names the arm that missed", () => {
    expect(caseOrderRefusal({ openCaseId: "case-9" }, "case-1")).toBe("held-by-another-case");
    expect(caseOrderRefusal({ status: "Cancelled" }, "case-1")).toBe("cancelled");
    expect(caseOrderRefusal({ status: "Paid", refundStatus: "pending" }, "case-1")).toBe("refund-pending");
    // A row that moved again between the claim and the read, or one this case already
    // holds: the sentence names the possibilities rather than picking one.
    expect(caseOrderRefusal(null, "case-1")).toBe("closed");
    expect(caseOrderRefusal({ status: "Paid", openCaseId: "case-1" }, "case-1")).toBe("closed");
  });

  it("puts the arm's sentence on the refusal the caller throws", async () => {
    // The sentence reaches a person through the error, so it is the error's message this
    // pins: a constructor that answered a fixed string would leave every reason assertion
    // above green and the admin reading the wrong sentence.
    const row: Record<string, any> = {
      id: oid,
      status: "Paid",
      refundStatus: "pending",
      fundsFrozenAt: null,
      openCaseId: null,
    };
    const refusedTx: any = {
      order_cases: { updateMany: jest.fn(async () => ({ count: 1 })), update: jest.fn() },
      order_events: { findMany: jest.fn(async () => []), findUnique: jest.fn().mockResolvedValue(null), create: jest.fn(async (args: any) => args?.data ?? {}) },
      orders: {
        findUnique: jest.fn(async () => ({ ...row })),
        updateMany: jest.fn(async () => ({ count: 0 })),
      },
    };

    const error = await setFundsFrozen({
      orderId: oid,
      caseId: "case-1",
      frozen: true,
      now: new Date(),
      tx: refusedTx,
    }).catch((e: any) => e);

    expect(error).toMatchObject({ code: "CASE_ORDER_HELD", reason: "refund-pending" });
    expect(error.message).toContain("refund pending");
    expect(error.message).not.toContain("another open case");
  });

  it("gives each arm its own sentence, and only the first blames another case", () => {
    const held = caseOrderHeldMessage("o1", "case-1", "held-by-another-case");
    const cancelled = caseOrderHeldMessage("o1", "case-1", "cancelled");
    const pending = caseOrderHeldMessage("o1", "case-1", "refund-pending");
    expect(held).toContain("another open case");
    expect(cancelled).not.toContain("another open case");
    expect(cancelled).toContain("Cancelled");
    expect(pending).not.toContain("another open case");
    expect(pending).toContain("refund pending");
    expect(new Set([held, cancelled, pending]).size).toBe(3);
  });
});

// The refundStatus arm on the freeze, which is the call site where it does work on a row
// that already exists. The open path cannot reach it: caseEligibility refuses any order
// carrying a refund state at the read (case-rules.ts:287-292), so on that path the arm is
// only a second window. A reopen asks no eligibility - the case is already there - and an
// order whose refund is pending is exactly the row an admin would find.
describe("the freeze on an order whose refund is already queued", () => {
  const freezeTx = (row: Record<string, any>) => {
    const tx: any = asTransactionClient(asTransactionClient(asTransactionHandle({
      order_cases: { findMany: jest.fn().mockResolvedValue([]), updateMany: jest.fn(async () => ({ count: 1 })), update: jest.fn() },
      order_events: { findMany: jest.fn(async () => []), findUnique: jest.fn().mockResolvedValue(null), create: jest.fn(async (args: any) => args?.data ?? {}) },
      orders: {
        findUnique: jest.fn(async () => ({ ...row })),
        updateMany: jest.fn(async ({ where, data }: any) => {
          if (!matches(where, row)) return { count: 0 };
          Object.assign(row, data);
          return { count: 1 };
        }),
      },

    ledger_entries: { findFirst: jest.fn().mockResolvedValue(null) },})));
    return tx;
  };

  it("refuses the mark on an order with a refund pending, though nothing cancelled it", async () => {
    // refundRecord(false, ...) leaves this row: the provider has not confirmed the refund,
    // so the money is already on its way back. A case taking the mark here would decide a
    // refund the queue is sending - the same double payment the cancel race produces, by
    // another road - and the admin is told which of the three arms refused it.
    const row: Record<string, any> = {
      id: oid,
      status: "Paid",
      refundStatus: "pending",
      fundsFrozenAt: null,
      openCaseId: null,
    };
    const tx = asTransactionClient(asTransactionClient(asTransactionHandle(freezeTx(row))));

    await expect(
      setFundsFrozen({ orderId: oid, caseId: "case-1", frozen: true, now: new Date(), tx }),
    ).rejects.toMatchObject({ code: "CASE_ORDER_HELD", reason: "refund-pending" });
    expect(row.openCaseId).toBeNull();
    // The arm is what refuses it: the same row, with only the status arm, matches.
    expect(matches({ id: oid, AND: [{ status: { not: "Cancelled" } }] }, row)).toBe(true);
  });

  it("still takes the mark on an order waiting for a hand payout", async () => {
    // The control for the arm: it refuses "pending" and nothing else. A manual_pending
    // order is money approved and not yet sent, and a reopen on it is legitimate.
    const row: Record<string, any> = {
      id: oid,
      status: "Paid",
      refundStatus: "manual_pending",
      fundsFrozenAt: null,
      openCaseId: null,
    };
    const tx = asTransactionClient(asTransactionClient(asTransactionHandle(freezeTx(row))));

    await expect(
      setFundsFrozen({ orderId: oid, caseId: "case-1", frozen: true, now: new Date(), tx }),
    ).resolves.toBe(true);
    expect(row.openCaseId).toBe("case-1");
  });
});

// The fallback is the arm nobody can name: the row moved again between the claim and the read
// that asks why. Its sentence is the one a person reads in that case, so it is the sentence
// this pins - "names all three" is otherwise a claim about a string no test reads.
describe("the fallback sentence for a row that moved again", () => {
  it("names the three states instead of picking one", () => {
    const fallback = caseOrderHeldMessage("o1", "case-1", "closed");

    expect(fallback).toContain("another case");
    expect(fallback).toContain("Cancelled");
    expect(fallback).toContain("refund");
    // Not one of the three arm sentences wearing the fallback's name.
    const arms = (["held-by-another-case", "cancelled", "refund-pending"] as const).map((reason) =>
      caseOrderHeldMessage("o1", "case-1", reason),
    );
    expect(arms).not.toContain(fallback);
  });

  it("is what a refusal carries when the read that asks why cannot answer", async () => {
    // A client that cannot answer the question is the second way to reach the fallback. The
    // catch is what keeps that from becoming a 500 with no sentence at all.
    const txRead: any = {
      order_cases: { updateMany: jest.fn(async () => ({ count: 0 })), update: jest.fn() },
      order_events: { findMany: jest.fn(async () => []), findUnique: jest.fn().mockResolvedValue(null), create: jest.fn(async (args: any) => args?.data ?? {}) },
      orders: {
        updateMany: jest.fn(async () => ({ count: 0 })),
        findUnique: jest.fn(async () => {
          throw new Error("client is not available");
        }),
      },
    };

    const error = await setFundsFrozen({
      orderId: oid,
      caseId: "case-1",
      frozen: true,
      now: new Date(),
      tx: txRead,
    }).catch((e: any) => e);

    expect(error).toMatchObject({ code: "CASE_ORDER_HELD", reason: "closed" });
    expect(error.message).toContain("another case");
    expect(error.message).toContain("Cancelled");
    expect(error.message).toContain("refund");
  });
});

// The leak the restore above closes, pinned in the only way an order-dependent leak can be: two cases
// in one describe, the first building a row whose id is not the module default's, the second asking the
// default id for its version. Without the afterEach the second read finds nothing, because the store
// it queries is the first case's row.
describe("a case that builds its row leaves nothing behind", () => {
  it("seeds the raw store to its own row", () => {
    // The default id, at a version no other case uses: the store this leaves behind answers 8 for the
    // next case's write, which is what makes the second case below able to tell the two apart.
    makeRow({ id: "64b7f0f0f0f0f0f0f0f0f0f0", stateVersion: 7, status: "Paid" });
  });

  it("answers from the module default again in the next case", async () => {
    const answer = await (tx as any).$runCommandRaw({
      findAndModify: "orders",
      query: { _id: { $oid: "64b7f0f0f0f0f0f0f0f0f0f0" } },
    });
    // The default's store holds that id at 1, so its first write answers 2. Without the afterEach this
    // reads 8 - the case above's seed, inherited by a case that never built it.
    expect(answer.value.stateVersion).toBe(2);
  });
});
