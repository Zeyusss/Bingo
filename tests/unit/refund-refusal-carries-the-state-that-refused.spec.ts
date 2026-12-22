jest.mock("stripe", () => class StripeMock {}, { virtual: true });
jest.mock("@packages/libs/redis", () => ({
  __esModule: true,
  default: { get: jest.fn(), del: jest.fn(), set: jest.fn() },
}));
// The controller module builds its own client at import; nothing here touches a database, and the
// case passes its own client to the function under test.
jest.mock("@packages/libs/prisma", () => {
  const client: any = { orders: { findUnique: jest.fn(), updateMany: jest.fn() } };
  client.$transaction = (fn: any) => fn(client);
  return { __esModule: true, default: client };
});

// The admin's sentence names the state that refused the write, and that state is only knowable from
// the write's own re-read: a second read at the call site is a second instant and could name a state
// that did not refuse. So `recordRefundOnOrder` reports what it found through `saw`, and this case
// drives the function to hold that. Delete `if (saw) saw.status = statusAsRead;` and this reds while
// every copy case stays green - which is how the assignment survived a suite of 3,696 tests.
import { recordRefundOnOrder } from "../../apps/order-service/src/controllers/order/orders";

const clientFor = (refundStatus: string | null) =>
  ({
    orders: {
      findUnique: async () => ({ refundStatus, refundedMinor: 0, refundSettledMinor: 0 }),
      updateMany: async () => ({ count: 1 }),
    },
  }) as any;

describe("a refused refund record carries the state that refused it", () => {
  it("reports the disputed row it found, and refuses the write", async () => {
    const saw: { status: string | null } = { status: null };
    const result = await recordRefundOnOrder("order-1", {}, () => ({}), clientFor("disputed"), undefined, saw);

    expect(result).toBe("settled-elsewhere");
    expect(saw.status).toBe("disputed");
  });

  it("reports a queued hand payout as that state, not as a settled refund", async () => {
    const saw: { status: string | null } = { status: null };
    await recordRefundOnOrder("order-2", {}, () => ({}), clientFor("manual_pending"), undefined, saw);
    expect(saw.status).toBe("manual_pending");
  });

  it("reports nothing when the caller did not ask", async () => {
    // The parameter is optional: most callers have no refusal to explain.
    const result = await recordRefundOnOrder("order-3", {}, () => ({}), clientFor("refunded"), undefined);
    expect(result).toBe("settled-elsewhere");
  });
});
