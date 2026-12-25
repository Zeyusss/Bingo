// The append a close makes when it also settles a refund figure.
//
// Four closes - the replaced-session claim, its reclaim, the seller-unavailable close and the
// refused-completion close - raised `refundSettledMinor` on the row and appended nothing, so the
// order's log carried a settled figure with no `refund_settled` event behind it. The per-arm cases
// live beside their arms; these are the two properties of the append itself that no single arm can
// show: that a write which moved nothing appends nothing, and that the same movement twice is one
// event rather than two.
//
// `recordOrderEventOnly` is stubbed here for one reason: the key it would write is the property
// under test, and the real writer needs a transaction double that models a unique index. What is
// asserted is the key the append asks for, computed by the writer's own `orderEventKey` rather than
// by a string in this file - so the case fails if the discriminator stops carrying the figures the
// write moved.
jest.mock("@packages/libs/prisma", () => {
  const client: any = { $transaction: jest.fn() };
  return { __esModule: true, default: client };
});

jest.mock("../../apps/order-service/src/utils/order-events", () => ({
  ...jest.requireActual("../../apps/order-service/src/utils/order-events"),
  recordOrderEventOnly: jest.fn(async () => ({ count: 1, seq: 1 })),
}));

import { appendRefundSettledIn } from "../../apps/order-service/src/utils/order-refund-record";
import { orderEventKey, recordOrderEventOnly } from "../../apps/order-service/src/utils/order-events";

const appended = () =>
  (recordOrderEventOnly as unknown as jest.Mock).mock.calls.map((call: any) => call[1]);

/** The transaction handle the append is handed; it is only a carrier for the stubbed writer. */
const tx: any = {};

const input = (over: Record<string, any> = {}) => ({
  orderId: "order-1",
  markerBeforeMinor: 0,
  markerAfterMinor: 200_00,
  totalMinor: 200_00,
  refundIds: undefined as any,
  ...over,
});

beforeEach(() => {
  (recordOrderEventOnly as unknown as jest.Mock).mockClear();
});

describe("what a close's refund append writes", () => {
  it("writes the marker's movement as the amount, and keys the event by it", async () => {
    await appendRefundSettledIn(tx, input());

    expect(appended()).toHaveLength(1);
    const event = appended()[0];
    expect(event.kind).toBe("refund_settled");
    expect(event.data).toEqual({ amountMinor: 200_00, full: true, caseId: null, refundKey: null });
    expect(orderEventKey(event)).toBe("refund_settled:order-1:provider-refund:raise:20000:20000");
  });

  it("appends nothing when the marker did not move, which is every ordinary close", async () => {
    // The row already carried its total: the close still writes its status, but nothing settled on
    // this run, so a `refund_settled` here would claim a movement of zero - and every plain close in
    // the tree would then append one.
    await appendRefundSettledIn(tx, input({ markerBeforeMinor: 200_00, markerAfterMinor: 200_00 }));

    expect(appended()).toEqual([]);
  });

  it("reads the increment shape the settled record produces, not just an absolute figure", async () => {
    // `settledRefundRecord` answers `{ increment }` on a row that already carries a marker, and a
    // reader that takes a number alone turns that into NaN - which wrote an amount nobody could
    // explain the first time this line was wrong.
    await appendRefundSettledIn(tx, input({ markerBeforeMinor: 120_00, markerAfterMinor: { increment: 80_00 } }));

    expect(appended()).toHaveLength(1);
    expect(appended()[0].data.amountMinor).toBe(80_00);
  });

  it("keys the same movement to one event, which is why a retried close cannot double the figure", async () => {
    // The close is keyed by the provider's event id precisely so it survives a webhook retry. The
    // append has to be keyed by what it records, or the retry would append a second copy of the
    // same money: `order_events.idempotencyKey` is unique, so the second write is the one the
    // database refuses. What this case proves is that both runs ask for the same key; the refusal
    // itself is the index's, and the retried close's own case is in the arm's spec.
    await appendRefundSettledIn(tx, input());
    await appendRefundSettledIn(tx, input());

    const keys = appended().map((event: any) => orderEventKey(event));
    expect(keys).toHaveLength(2);
    expect(new Set(keys).size).toBe(1);
  });

  it("keys two different movements apart, so a second refund on the same order is its own event", async () => {
    await appendRefundSettledIn(tx, input({ markerBeforeMinor: 0, markerAfterMinor: 120_00, totalMinor: 200_00 }));
    await appendRefundSettledIn(tx, input({ markerBeforeMinor: 120_00, markerAfterMinor: 200_00 }));

    const keys = appended().map((event: any) => orderEventKey(event));
    expect(new Set(keys).size).toBe(2);
    expect(appended().map((event: any) => event.data.amountMinor)).toEqual([120_00, 80_00]);
    // The first is not the whole order's money, so it does not claim to be.
    expect(appended().map((event: any) => event.data.full)).toEqual([false, true]);
  });
});
