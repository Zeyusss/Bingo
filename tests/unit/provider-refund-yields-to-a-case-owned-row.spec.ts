// A provider refund on a replaced session records the fact without overwriting a case's figure.
//
// The two close arms used to write settledRefundRecord/refundRecord under `where: { id, status }`
// alone, so an order a case had priced (refundStatus "manual_pending") or a person was settling
// had its refund fields overwritten by the webhook, and the case's own settle route then matched
// nothing. The provider has already sent the money back - that is what puts the handler there -
// so the close cannot refuse the fact. It declines the row and records the fact on the log.
import fs from "fs";
import path from "path";

jest.mock("stripe", () => class StripeMock {}, { virtual: true });
jest.mock("node-cron", () => ({
  __esModule: true,
  default: { schedule: jest.fn(() => ({ stop: jest.fn(), start: jest.fn() })) },
}));
jest.mock("@packages/libs/prisma", () => ({
  __esModule: true,
  default: { $transaction: jest.fn(), orders: { updateMany: jest.fn(), findUnique: jest.fn() } },
}));
jest.mock("@packages/libs/redis", () => ({
  __esModule: true,
  default: { get: jest.fn(), set: jest.fn(), del: jest.fn() },
}));
jest.mock("../../apps/order-service/src/utils/order-events", () => ({
  ...jest.requireActual("../../apps/order-service/src/utils/order-events"),
  recordOrderEventOnly: jest.fn(async () => ({ count: 1, seq: 1 })),
}));

import prisma from "@packages/libs/prisma";
import { recordOrderEventOnly } from "../../apps/order-service/src/utils/order-events";
import {
  providerCloseNeedsNoRefundRecord,
  orderCarriesARefundRecord,
  noteProviderRefundOwnedElsewhere,
} from "../../apps/order-service/src/controllers/order/orders";

const db = prisma as any;
const append = recordOrderEventOnly as unknown as jest.Mock;

beforeEach(() => {
  jest.clearAllMocks();
  db.$transaction = jest.fn(async (fn: any) => fn({}));
});

describe("the provider-side close yields a refund a case or a person owns", () => {
  // Every status the collection can hold, plus one nobody has written yet. The old guard was a
  // `notIn` over a free String, so it claimed `manual`, `manual_settled`, `pending` and any value
  // invented later - the states it exists to protect. This asserts the row per status rather than
  // the clause's shape, so a status added tomorrow is covered without an edit here.
  const RECORDED = [
    "manual_pending",
    "manual_settled",
    "manual",
    "pending",
    "refunded",
    "disputed",
    "unverified",
    "failed",
    "case_owned_later",
  ];

  it.each(RECORDED)("does not claim a row that records %s", (status) => {
    const row = { id: "order-1", status: "abandoned", refundStatus: status };
    expect(claimMatches(row)).toBe(false);
    // And the close knows why it did not claim it, so the fact is recorded on the log instead.
    expect(orderCarriesARefundRecord(row)).toBe(true);
  });

  it("claims a row that carries no refund record, in both shapes the collection holds", () => {
    // Checkout writes the column as null; the rows older than that write carry it absent.
    expect(claimMatches({ id: "order-1", status: "abandoned", refundStatus: null })).toBe(true);
    expect(claimMatches({ id: "order-1", status: "abandoned" })).toBe(true);
    expect(orderCarriesARefundRecord({ id: "order-1", status: "abandoned" })).toBe(false);
    expect(orderCarriesARefundRecord({ id: "order-1", refundStatus: "   " })).toBe(false);
  });

  it("builds the claim from the shared absent-column filter", () => {
    // `unset` is the tree's one filter for an optional column: Prisma does not match
    // `{ refundStatus: null }` against a field that was never written, so a bare null test would
    // match no checkout row and the close would silently stop claiming anything.
    expect(providerCloseNeedsNoRefundRecord()).toEqual({
      OR: [{ refundStatus: null }, { refundStatus: { isSet: false } }],
    });
  });

  it("records the provider's amount and refund id on the log instead of the row", async () => {
    await noteProviderRefundOwnedElsewhere({
      order: { id: "order-1", total: 250, status: "abandoned", refundStatus: "manual_pending" },
      refunded: true,
      refundId: "re_123",
      eventId: "evt_1",
      arm: "replaced-session-reclaim",
    });

    expect(db.orders.updateMany).not.toHaveBeenCalled();
    expect(append).toHaveBeenCalledTimes(1);
    const event = append.mock.calls[0][1];
    expect(event.kind).toBe("refund_settled");
    expect(event.actorType).toBe("provider");
    expect(event.data.amountMinor).toBe(25000);
    expect(event.data.refundId).toBe("re_123");
    expect(event.data.note).toContain("manual_pending");
    expect(event.data.note).toContain("250.00");
    expect(event.discriminator).toContain("evt_1");
  });

  it("says a refund that has not settled is committed, not settled", async () => {
    await noteProviderRefundOwnedElsewhere({
      order: { id: "order-2", total: 100, status: "abandoned", refundStatus: "disputed" },
      refunded: false,
      refundId: "re_456",
      eventId: "evt_2",
      arm: "replaced-session",
    });
    expect(append.mock.calls[0][1].kind).toBe("refund_committed");
  });

  it("carries the guard on both close arms", () => {
    const source = fs.readFileSync(
      path.join(process.cwd(), "apps/order-service/src/controllers/order/orders.ts"),
      "utf8",
    );
    const guarded = source.match(/AND: \[[^\]]*providerCloseNeedsNoRefundRecord\(\)[^\]]*\]/g) ?? [];
    expect(guarded.length).toBe(2);
    // Both arms note the refund they declined to write.
    expect(source.match(/noteProviderRefundOwnedElsewhere\(\{/g)?.length).toBe(2);
  });
});

// The claim's clause read as a predicate over a row: `unset(field)` is the two-arm OR, and a
// matcher that answered yes to everything would make the per-status cases pass on nothing.
function claimMatches(row: Record<string, any>): boolean {
  const clause = providerCloseNeedsNoRefundRecord();
  return (clause.OR as any[]).some((arm) => {
    const spec = arm.refundStatus;
    const present = "refundStatus" in row && row.refundStatus !== undefined;
    if (spec && typeof spec === "object" && "isSet" in spec) return spec.isSet === false ? !present : present;
    return !present || row.refundStatus === spec;
  });
}
