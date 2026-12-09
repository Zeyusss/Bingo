// The two refund arms that no machine finishes, and the email that used to promise
// a retry for them.
//
// processRefund answers three ways, and only two of them were visible to a caller
// reading `refunded`: a Stripe answer that failed throws, while the Paymob arm and
// the row with no paymentIntentId return refunded:false with pending:false and no
// error. Both of those are manual - a person moves the money - and both were
// emailed the same "we could not confirm the refund ... it is being retried
// automatically" sentence a throw gets, which is a promise nothing on either arm
// keeps. The result now carries `manual`, the call sites pass it, and the templates
// have an arm for it.
import * as fs from "fs";
import * as path from "path";
import ejs from "ejs";

const mockRefunds = { create: jest.fn() };
const mockIntents = { retrieve: jest.fn() };

jest.mock(
  "stripe",
  () => {
    class StripeMock {
      static instances: any[] = [];
      refunds = mockRefunds;
      paymentIntents = mockIntents;
      constructor() {
        StripeMock.instances.push(this);
      }
    }
    return { __esModule: true, default: StripeMock };
  },
  { virtual: true },
);

import { processRefund } from "../../apps/order-service/src/utils/processRefund";

const order = (over: Record<string, any> = {}) => ({
  id: "order-1",
  paymentMethod: "Credit Card",
  paymentIntentId: "pi_1",
  total: 100,
  ...over,
});

beforeEach(() => {
  mockRefunds.create.mockReset();
  mockIntents.retrieve.mockReset();
  mockIntents.retrieve.mockResolvedValue({ amount: 10000, amount_refunded: 0 });
});

describe("processRefund's manual arms", () => {
  it("answers the Paymob arm with manual, and sends nothing to Stripe", async () => {
    const result = await processRefund(order({ paymentMethod: "Paymob" }));

    expect(result).toMatchObject({ refunded: false, pending: false, manual: true });
    expect(mockRefunds.create).not.toHaveBeenCalled();
  });

  it("answers a row with no paymentIntentId with manual, and sends nothing", async () => {
    const result = await processRefund(order({ paymentIntentId: null }));

    expect(result).toMatchObject({ refunded: false, pending: false, manual: true });
    expect(mockRefunds.create).not.toHaveBeenCalled();
  });

  it("still throws on a failed Stripe answer rather than calling it manual", async () => {
    mockRefunds.create.mockResolvedValue({ status: "failed" });

    await expect(processRefund(order())).rejects.toThrow(/failed/);
  });

  it("keeps the pending answer apart from manual", async () => {
    mockRefunds.create.mockResolvedValue({ status: "pending" });

    const result = await processRefund(order());

    expect(result).toMatchObject({ refunded: false, pending: true });
    expect(result.manual).toBeUndefined();
  });

  it("leaves the cash arm as it was", async () => {
    // Out of scope for this row: nothing was paid online, so the email is not the
    // card retry sentence's business. Pinned here so a later arm cannot quietly
    // borrow it.
    const result = await processRefund(order({ paymentMethod: "Cash on delivery" }));

    expect(result).toMatchObject({ refunded: false, pending: false });
    expect(result.manual).toBeUndefined();
  });
});

const templates: Array<{ name: string; extra: Record<string, any> }> = [
  { name: "order-out-of-stock-refund", extra: { product: "Blue kettle" } },
  { name: "order-coupon-unavailable-refund", extra: { coupon: "SAVE10" } },
  { name: "order-cancelled-seller-unavailable", extra: {} },
];

const render = (
  t: { name: string; extra: Record<string, any> },
  flags: Record<string, any>,
) =>
  ejs.render(
    fs.readFileSync(
      path.join(__dirname, `../../packages/mail/templates/${t.name}.ejs`),
      "utf8",
    ),
    {
      name: "Zeyad",
      orderIds: ["order-1"],
      amount: "100.00",
      refunded: false,
      refundLine: "Being processed",
      ...flags,
      ...t.extra,
    },
  );

const MANUAL = "We could not send this refund back automatically. It has to be finished by hand on our side";
const FAILURE = "We could not confirm the refund with our payment provider on the first try";

describe.each(templates)("$name", (t) => {
  it("tells the buyer a hand refund is finished by hand, not that it is being retried", () => {
    const html = render(t, { refundManual: true });

    expect(html).toContain(MANUAL);
    expect(html).not.toContain(FAILURE);
    expect(html).not.toContain("being retried automatically");
    // The order was still cancelled and the refund is still on its way.
    expect(html).toContain("Being processed");
  });

  it("keeps the retry sentence for a throw", () => {
    const html = render(t, { refundManual: false });

    expect(html).toContain(FAILURE);
    expect(html).not.toContain(MANUAL);
  });

  it("renders exactly today's failure copy for a caller that passes neither flag", () => {
    const html = render(t, {});

    expect(html).toContain(FAILURE);
    expect(html).toContain("being retried automatically");
    expect(html).not.toContain(MANUAL);
  });

  it("leaves the pending arm alone", () => {
    const html = render(t, { refundPending: true });

    expect(html).not.toContain(FAILURE);
    expect(html).not.toContain(MANUAL);
    expect(html).toContain("You do not need to do anything.");
  });
});
