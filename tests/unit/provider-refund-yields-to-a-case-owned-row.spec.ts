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
  REFUND_OWNED_ELSEWHERE,
  refundNotOwnedElsewhere,
  noteProviderRefundOwnedElsewhere,
} from "../../apps/order-service/src/controllers/order/orders";

const db = prisma as any;
const append = recordOrderEventOnly as unknown as jest.Mock;

beforeEach(() => {
  jest.clearAllMocks();
  db.$transaction = jest.fn(async (fn: any) => fn({}));
});

describe("the provider-side close yields a refund a case or a person owns", () => {
  it("guards on the absence of a recorded refund, the same arm charge.refunded uses", () => {
    expect(REFUND_OWNED_ELSEWHERE).toEqual(
      expect.arrayContaining(["refunded", "disputed", "manual_pending", "unverified"]),
    );
    // `notIn` does not match a row where the field was never written, so absence is its own arm.
    expect(refundNotOwnedElsewhere()).toEqual({
      OR: [
        { refundStatus: { notIn: [...REFUND_OWNED_ELSEWHERE] } },
        { refundStatus: { isSet: false } },
      ],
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
    const guarded = source.match(/AND: \[[^\]]*refundNotOwnedElsewhere\(\)[^\]]*\]/g) ?? [];
    expect(guarded.length).toBe(2);
    // Both arms note the refund they declined to write.
    expect(source.match(/noteProviderRefundOwnedElsewhere\(\{/g)?.length).toBe(2);
  });
});
