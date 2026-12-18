import { asTransactionHandle } from "../helpers/interactive-transaction-fixture";

// The event key names a fact at a position, not a transition from a state.
//
// A key built from the status alone made the second cancellation of the same order
// look like a retry of the first: `recordOrderEvent` reads the key before it evaluates
// the claim, answers count 0, and the fact is dropped without leaving drift. The chain
// that reaches it is this cut's own undo - cancel a Paid order, the provider refuses
// the refund, the order goes back to Paid, and the admin cancels again.
jest.mock("@packages/libs/prisma", () => ({ __esModule: true, default: {} }));

import fs from "fs";
import path from "path";
import { cancelOrderClaim } from "../../apps/order-service/src/utils/order-cancel";
import { positionedDiscriminator } from "../../apps/order-service/src/utils/order-events";
const { resetRawCommandDoubles } = require("../helpers/raw-command");

beforeEach(() => {
  resetRawCommandDoubles();
});

const ROOT = path.join(__dirname, "..", "..");

/** A transaction whose order row and event log live in memory, so a second claim sees the first. */
const liveTx = (row: any) => {
  const events: any[] = [];
  // The version the order's row moves to: the row carries 1, so the write lands on 2, and a second
  // write in the same case lands on the next number. Keyed by the order the command names.
  const orderVersions = new Map<string, number>();
  const rowsById = new Map<string, any>();
  const versionMove = (command: any) => {
    const orderId = command?.query?._id?.$oid ?? command?.query?._id ?? "order";
    const next = (orderVersions.get(String(orderId)) ?? Number(rowsById.get(String(orderId))?.stateVersion ?? 0)) + 1;
    orderVersions.set(String(orderId), next);
    // The row follows the write, once: the typed claim does not set `stateVersion` on this path, so
    // this raw move is the only thing that moves it. Bumping it in both places counted one write
    // twice, and the writer's guard caught the arithmetic rather than a race.
    const live = rowsById.get(String(orderId));
    if (live) live.stateVersion = next;
    return { value: { stateVersion: next }, ok: 1 };
  };
  const tx = asTransactionHandle({
    // The cancel claim asks the order's decided cases and the ledger whether one still stands
    // against the money moving (order-cancel-decision.ts); nothing is decided in these cases.
    order_cases: { aggregateRaw: jest.fn(async () => []), findMany: async () => [] },
    ledger_entries: { findFirst: async () => null },
    $runCommandRaw: jest.fn(async (command: any) => versionMove(command)),
    order_events: {
      // The log, for the writer's fallback: a row past version 0 whose snapshot
      // this build cannot read folds its events rather than starting from the identity.
      findMany: jest.fn(async () => []),
      findUnique: async (args: any) =>
        events.find((e) => e.idempotencyKey === args?.where?.idempotencyKey) ?? null,
      create: async (args: any) => {
        events.push(args.data);
        return args.data;
      },
    },
    orders: {
      findUnique: async (args: any) => {
        if (args?.select?.stateVersion) return { stateVersion: row.stateVersion };
        return { refundSettledMinor: 0 };
      },
      updateMany: async (args: any) => {
        // The claim's own guard, evaluated against the row as it stands.
        if (args?.where?.status !== undefined && args.where.status !== row.status) return { count: 0 };
        Object.assign(row, args.data);
        rowsById.set(String(row.id), row);
        return { count: 1 };
      },
    },
    products: { updateMany: async () => ({ count: 1 }) },
    coupon_redemptions: { findMany: async () => [], deleteMany: async () => ({ count: 1 }) },
    coupon_user_usage: { updateMany: async () => ({ count: 1 }) },
    discount_codes: { updateMany: async () => ({ count: 1 }) },
  });
  return { tx, events, row };
};

describe("positionedDiscriminator", () => {
  it("appends the order's position to the transition it names", () => {
    expect(positionedDiscriminator("from:Paid", 7)).toBe("from:Paid:v7");
    expect(positionedDiscriminator("from:Paid", 0)).toBe("from:Paid:v0");
  });

  it("keys a row that predates the column at position 0", () => {
    // Prisma does not apply a schema default on read, so an order that predates cut 1
    // answers undefined. That is position 0 - an order with no events behind it - and
    // it must not become the string "vundefined", which is stable across every
    // transition and would be this defect wearing a number.
    expect(positionedDiscriminator("from:Paid", undefined)).toBe("from:Paid:v0");
    expect(positionedDiscriminator("from:Paid", null)).toBe("from:Paid:v0");
  });

  it("refuses a value that is present but is not a position", () => {
    expect(() => positionedDiscriminator("from:Paid", "3")).toThrow(/stateVersion/);
    expect(() => positionedDiscriminator("from:Paid", 1.5)).toThrow(/stateVersion/);
    expect(() => positionedDiscriminator("from:Paid", -1)).toThrow(/stateVersion/);
    expect(() => positionedDiscriminator("from:Paid", Number.NaN)).toThrow(/stateVersion/);
  });
});

describe("a cancellation reverted and claimed again", () => {
  it("records the second cancellation rather than answering a retry", async () => {
    const { tx, events, row } = liveTx({
      id: "o1",
      status: "Paid",
      deliveryStatus: "Ordered",
      stateVersion: 1,
      refundStatus: null,
    });

    const first = await cancelOrderClaim(tx, { ...row }, [], { unitsAlreadyReturned: true });
    expect(first).not.toBe(false);
    expect(events).toHaveLength(1);
    const firstKey = events[0].idempotencyKey;
    expect(firstKey).toContain(":from:Paid:v1");

    // The provider refused the refund, so the undo puts the order back where it was -
    // the same status, one position further on.
    row.status = "Paid";
    row.deliveryStatus = "Ordered";
    row.refundStatus = null;
    row.stateVersion = 2;

    const second = await cancelOrderClaim(tx, { ...row }, [], { unitsAlreadyReturned: true });

    // The regression this fixes: with the status alone in the key this was count 0 and
    // the route answered "already cancelled" to a cancellation that used to work.
    expect(second).not.toBe(false);
    expect(events).toHaveLength(2);
    expect(events[1].idempotencyKey).toContain(":from:Paid:v2");
    expect(events[1].idempotencyKey).not.toBe(firstKey);
    expect(row.status).toBe("Cancelled");
  });

  it("still answers a retry of the same request as a retry", async () => {
    const { tx, events, row } = liveTx({
      id: "o1",
      status: "Paid",
      deliveryStatus: "Ordered",
      stateVersion: 1,
      refundStatus: null,
    });

    await cancelOrderClaim(tx, { ...row }, [], { unitsAlreadyReturned: true });
    // Nothing moved between the two calls: the same row, the same position. That is a
    // retry of one fact, and the courtesy read must still answer count 0 for it.
    const retry = await cancelOrderClaim(tx, { ...row, status: "Paid", stateVersion: 1 }, [], {
      unitsAlreadyReturned: true,
    });

    // false is the claim losing, which is what a retry of one fact must still be: the
    // courtesy read answers before the claim and the route says "already cancelled".
    expect(retry).toBe(false);
    expect(events).toHaveLength(1);
  });

  it("cancels a row that predates the column, keyed at position 0", async () => {
    const { tx, events, row } = liveTx({ id: "o1", status: "Paid", deliveryStatus: "Ordered" });
    const result = await cancelOrderClaim(tx, { ...row }, [], { unitsAlreadyReturned: true });

    expect(result).not.toBe(false);
    expect(events).toHaveLength(1);
    expect(events[0].idempotencyKey).toContain(":from:Paid:v0");
  });
});

describe("every transition key in the chain names its position", () => {
  // Source assertions, one per site. They are deliberately not behavioural: the four
  // routes need their whole request harness to reach the writer, and the property that
  // matters here is that the key is built through the checked helper rather than by a
  // template string that a later edit can quietly restore.
  const sites: [string, string][] = [
    ["apps/order-service/src/utils/order-cancel.ts", "positionedDiscriminator(`from:${order.status}`, order.stateVersion ?? 0)"],
    [
      "apps/order-service/src/controllers/order/orders.ts",
      'positionedDiscriminator(\n          `from:${existingOrder.deliveryStatus ?? "none"}`',
    ],
    ["apps/order-service/src/controllers/order/orders.ts", "positionedDiscriminator(resolution, order.stateVersion ?? 0)"],
    ["apps/order-service/src/controllers/order/orders.ts", "positionedDiscriminator(`undo:${order.status}`, order.stateVersion ?? 0)"],
    ["apps/order-service/src/controllers/order/reconciliation.ts", "positionedDiscriminator(`close:${order.status}`, order.stateVersion ?? 0)"],
  ];

  it.each(sites)("%s builds its key through the checked helper", (file, marker) => {
    const source = fs.readFileSync(path.join(ROOT, file), "utf8");
    expect(source).toContain(marker);
  });

  it("has no transition key left as a bare status template", () => {
    const files = [
      "apps/order-service/src/utils/order-cancel.ts",
      "apps/order-service/src/controllers/order/orders.ts",
      "apps/order-service/src/controllers/order/reconciliation.ts",
    ];
    for (const file of files) {
      const source = fs.readFileSync(path.join(ROOT, file), "utf8");
      expect(source).not.toMatch(/discriminator: `(from|undo|close):/);
      expect(source).not.toMatch(/discriminator: resolution,/);
    }
  });
});
