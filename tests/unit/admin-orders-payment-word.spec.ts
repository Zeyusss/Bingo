// The admin orders list's payment column, answered by the server.
//
// Row 1076. The column printed the row's own `status`, and nothing moves that column off "Paid"
// when money goes back - `processRefund` writes the refund columns and leaves the status where
// the webhook put it. So a fully refunded order read "Paid" in the one column an operator scans
// to see whether the money arrived, while the Payments page beside it netted the same order to
// zero, the buyer's list called it "Refund issued", and the order's own page printed its refund
// row. A grep of the page for "refund" returned nothing at all.
//
// These tests pin the server's answer, not the page: the word comes from
// `refundWordInsteadOfPaid`, the rule the buyer's page prints with, so there is no second
// vocabulary to drift. Prisma is mocked, so this proves the mapping and the projection - the
// fake returns only the columns the query asks for, which is what makes a missing select column
// fail here rather than look like a working one.
jest.mock("stripe", () => class StripeMock {}, { virtual: true });
jest.mock("@packages/libs/redis", () => ({ __esModule: true, default: { get: jest.fn(), set: jest.fn(), del: jest.fn() } }));
jest.mock("@packages/libs/prisma", () => ({
  __esModule: true,
  default: {
    orders: { findMany: jest.fn().mockResolvedValue([]), count: jest.fn().mockResolvedValue(0) },
  },
}));
jest.mock("@packages/mail", () => ({ sendEmail: jest.fn() }));
jest.mock("@packages/libs/logs/structured-logger", () => ({
  createLogger: () => ({ info: jest.fn(), error: jest.fn(), debug: jest.fn() }),
}));

import prisma from "@packages/libs/prisma";
import { getAdminOrders } from "../../apps/order-service/src/controllers/order";

const db = prisma as any;

const makeRes = () => {
  const res: any = {};
  res.status = jest.fn().mockReturnValue(res);
  res.json = jest.fn().mockReturnValue(res);
  return res;
};

// Prisma answers with the selected columns only, so the fake does too.
const selectFrom = (row: Record<string, any>, select?: Record<string, any>) => {
  if (!select) return { ...row };
  const out: Record<string, any> = {};
  for (const key of Object.keys(select)) {
    if (select[key] === true) out[key] = row[key];
    // The nested buyer and shop are selected as objects; the mapping picks from them.
    else if (select[key] && typeof select[key] === "object") out[key] = row[key];
  }
  return out;
};

const run = async (rows: any[]) => {
  db.orders.findMany.mockImplementation(async (args: any) =>
    rows.map((row) => selectFrom(row, args?.select)),
  );
  db.orders.count.mockResolvedValue(rows.length);
  const res = makeRes();
  await getAdminOrders({ query: {} } as any, res, jest.fn());
  const payload = res.json.mock.calls[0][0];
  const byId = (id: string) => payload.orders.find((o: any) => o.id === id);
  return { payload, byId, select: db.orders.findMany.mock.calls[0][0].select };
};

// One row per shape the list holds, at 1,000 EGP each (the refund figures are piastres).
const order = (id: string, extra: Record<string, any>) => ({
  id,
  total: 1000,
  status: "Paid",
  isDeleted: false,
  paymentMethod: "Credit Card",
  platformFeeMinor: 10000,
  createdAt: new Date("2026-12-01T10:00:00.000Z"),
  refundStatus: null,
  refundedMinor: null,
  refundSettledMinor: null,
  refundUnattributedAt: null,
  needsReconciliationAt: null,
  fundsFrozenAt: null,
  openCaseId: null,
  chargebackLostAt: null,
  chargebackLostMinor: null,
  user: null,
  shop: null,
  ...extra,
});

beforeEach(() => {
  jest.clearAllMocks();
});

const FOLD_REFUNDED = {
  version: 4,
  status: "Paid",
  deliveryStatus: null,
  moneyState: "refunded",
  paymentTerms: null,
  refundedMinor: 0,
  committedMinor: 0,
  problemOpen: false,
  problemResolved: false,
  caseOpen: false,
  wasDelivered: true,
  wasCancelled: false,
  unattributedAt: null,
  unknownKinds: [],
};

describe("getAdminOrders payment word, from the fold", () => {
  it("stops a row reading Paid when the fold says the money went back and no column does", async () => {
    // The row this was filed on: 500.00, no column pricing a refund, a current snapshot whose fold
    // says `refunded`. The money readers price it at zero because they read that snapshot; the word
    // read only the columns, so it printed a green "Paid" above a figure of 0.
    const { byId } = await run([
      order("fold-refunded", { total: 500, stateProjection: FOLD_REFUNDED, stateVersion: 4 }),
      // The control: same shape, no snapshot. The word keeps the column's own answer, which is the
      // fallback both readers take when there is no fold to read.
      order("no-fold", { total: 500 }),
    ]);

    expect(byId("fold-refunded").paymentWord).not.toBe("Paid");
    // The label the shared vocabulary gives this state on the orders surface.
    expect(byId("fold-refunded").paymentWord).toBe("Refund issued");
    expect(byId("no-fold").paymentWord).toBe("Paid");
  });
});

describe("getAdminOrders payment word (row 1076)", () => {
  it("stops a fully refunded order reading as Paid", async () => {
    const { byId } = await run([
      // The row the defect was filed on: the card payment settled, then the whole 1,000 came
      // back. The status column still says Paid and the refund columns say the money went back.
      order("refunded-in-full", { refundStatus: "refunded", refundedMinor: 100000, refundSettledMinor: 100000 }),
      // The same money with no status at all: the CASE_MOVED recovery and the admin clear of an
      // unattributed refund both write the settled figure and leave the status empty.
      order("settled-no-status", { refundSettledMinor: 100000 }),
      // Part of the money came back and the order is still Paid for the rest. The shared rule
      // keeps "Paid" here on purpose: part of the payment is still with the platform, and the
      // buyer's page prints the partial sentence under its own Paid line rather than replacing
      // the word. This list has one pill and no second line, so the row reads Paid - extending
      // the rule to partials would change the word on every surface that prints it, which is a
      // different row from this one.
      order("part-refunded", { refundSettledMinor: 40000 }),
      // A refund the provider has and has not settled.
      order("refund-pending", { refundStatus: "pending", refundedMinor: 100000 }),
      // The control: nothing happened to this one's money, so the column keeps its own word.
      order("paid", {}),
    ]);

    expect(byId("refunded-in-full").paymentWord).toBe("Refund issued");
    expect(byId("settled-no-status").paymentWord).toBe("Refund issued");
    expect(byId("part-refunded").paymentWord).toBe("Paid");
    expect(byId("refund-pending").paymentWord).toBe("Refund pending");
    expect(byId("paid").paymentWord).toBe("Paid");
  });

  it("keeps the column's word where it is still true", async () => {
    const { byId } = await run([
      // A failed refund moved no money. "Paid" is still where the money is, and the attempt has
      // its own line on the order's page; replacing the word here would claim a refund happened.
      order("refund-failed", { refundStatus: "failed" }),
      // Cancelled is a fact about the order, not a claim about the payment: the refund line under
      // it is a second fact, so the column keeps the word the cancellation wrote.
      order("cancelled-refunded", { status: "Cancelled", refundStatus: "refunded", refundSettledMinor: 100000 }),
      // Cash at the door: nothing went through the platform, so no refund sentence speaks for it.
      order("cash-at-door", { status: "Pending", paymentMethod: "Cash on Delivery", platformFeeMinor: 0 }),
    ]);

    expect(byId("refund-failed").paymentWord).toBe("Paid");
    expect(byId("cancelled-refunded").paymentWord).toBe("Cancelled");
    expect(byId("cash-at-door").paymentWord).toBe("Pending");
  });

  it("reads the sweep's guards, so a refund nobody is asking about any more is not called pending", async () => {
    // An unverified refund whose row carries the case hold: the sweep will not ask again, so the
    // reader answers with the hold's own label rather than "Checking your refund". The guard is a
    // column the fold never sees - drop it from the select and this row falls back to the
    // unverified label, which is the promise nobody keeps.
    const { byId } = await run([
      order("held", { refundStatus: "unverified", refundedMinor: 100000, openCaseId: "64b7f0f0f0f0f0f0f0f0f0f01" }),
    ]);

    expect(byId("held").paymentWord).toBe("Held for your case");
  });

  it("asks for the columns the word is chosen from, and sends the word rather than the figures", async () => {
    const { payload, select } = await run([
      order("refunded-in-full", { refundStatus: "refunded", refundedMinor: 100000, refundSettledMinor: 100000 }),
    ]);

    // The projection: the settled figure the money columns already carry, and the three guards
    // behind the sweep's stop, which nothing else on this list asked for.
    expect(select.refundSettledMinor).toBe(true);
    expect(select.needsReconciliationAt).toBe(true);
    expect(select.fundsFrozenAt).toBe(true);
    expect(select.openCaseId).toBe(true);

    // The guards are read to choose the word and never leave the server, and the settled figure
    // is not in the admin list's response either: the row carries the answer, not the arithmetic.
    const row = payload.orders[0];
    for (const key of [
      "needsReconciliationAt",
      "fundsFrozenAt",
      "openCaseId",
      "chargebackLostAt",
      "chargebackLostMinor",
      "refundSettledMinor",
    ]) {
      expect(row).not.toHaveProperty(key);
    }
  });
});
