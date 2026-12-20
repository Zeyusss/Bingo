jest.mock("@packages/libs/prisma", () => ({ __esModule: true, default: { $transaction: jest.fn() } }));

import { asTransactionClient } from "../helpers/interactive-transaction-fixture";
import { lowerSettledMarkerForFailedRefund } from "../../apps/order-service/src/utils/order-refund-record";

// The seam `asTransactionClient` names, pinned rather than described.
//
// The wrapper is a cast: a spec's fixture is a partial client - the delegates that spec needed -
// and `Prisma.TransactionClient` is the shape the production signatures demand since the
// transaction handles stopped being `any`. The cast asserts the fixture satisfies that shape, and
// the trade it takes is that a fixture missing a delegate the code under test actually reads fails
// at runtime, on the property, rather than at the compiler.
//
// That trade is only honest if it is the failure that actually happens. This spec hands a fixture
// with one delegate through the wrapper and asserts the code under test fails on the missing one -
// so the 89 call sites that use the wrapper are a documented seam with a measured cost, not a
// suppression with a comment above it.

// A fixture with the delegate the code under test does not read, and without the one it reads
// first: `lowerSettledMarkerForFailedRefund` opens on `tx.orders.findUnique`.
const fixtureWithoutOrders = {
  order_events: {
    findMany: async () => [],
    create: async () => ({}),
  },
};

describe("the transaction-client seam", () => {
  it("passes a partial fixture through the cast without complaint", () => {
    // The cast itself never throws: it is a type-level assertion and nothing else. A test that
    // expected it to validate the object would be testing a guarantee it does not give.
    expect(() => asTransactionClient(fixtureWithoutOrders)).not.toThrow();
  });

  it("fails at runtime, on the missing delegate, when the code reads one the fixture lacks", async () => {
    // `lowerSettledMarkerForFailedRefund` reads `order_events` before it writes, which this fixture
    // does not carry. The failure is a property read on undefined, at the call, which is the cost
    // the cast's doc comment states - and it is measured here rather than assumed.
    await expect(
      lowerSettledMarkerForFailedRefund({
        tx: asTransactionClient(fixtureWithoutOrders),
        orderId: "order-1",
        refundId: "re_missing_delegate",
        amountMinor: 1_000,
      }),
    ).rejects.toThrow(/orders|undefined/i);
  });
});
