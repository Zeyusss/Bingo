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
import { refundLineFor } from "../../packages/utils/refund-copy";

const mockRefunds = { create: jest.fn(), list: jest.fn() };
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
  // processRefund asks the provider whether this order's money is already back
  // before it sends anything (row 1472); these arms are about what it sends.
  mockRefunds.list.mockReset();
  mockRefunds.list.mockResolvedValue({ data: [] });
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

// `firstParagraph` says whether this template's opening sentence has the manual
// arm yet. The seller-unavailable template is held: its opening is one sentence
// split across an if/else ("so we cancelled your order" then "and refunded your
// payment in full."), so it cannot take the manual sentence until the settled
// arm's own sentence lands and both arms stand alone. Asserting the fixed words
// there before that would be a test that agrees with a tree that is not true.
const templates: Array<{
  name: string;
  extra: Record<string, any>;
  firstParagraph: boolean;
}> = [
  { name: "order-out-of-stock-refund", extra: { product: "Blue kettle" }, firstParagraph: true },
  { name: "order-coupon-unavailable-refund", extra: { coupon: "SAVE10" }, firstParagraph: true },
  { name: "order-cancelled-seller-unavailable", extra: {}, firstParagraph: true },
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
      refundSentence: refundLineFor("refunded"),
      ...flags,
      ...t.extra,
    },
  );

const MANUAL = "We could not send this refund back automatically. It has to be finished by hand on our side";
const FAILURE = "We could not confirm the refund with our payment provider on the first try";

describe.each(templates)("$name", (t) => {
  it("tells the buyer a hand refund is finished by hand, and never that it is being processed", () => {
    // The pairing the caller sends for this arm: the box reads "Still owed".
    const html = render(t, { refundManual: true, refundLine: "Still owed" });

    // Both halves. The phrases that must be there, so an edit that drops one of
    // them fails a positive assertion and not only a negative one...
    expect(html).toContain(MANUAL);
    expect(html).toContain("Still owed");
    if (t.firstParagraph) {
      expect(html).toContain("has not gone back to you yet");
    }
    // ...and the ones that must not: the retry sentence, the "being processed"
    // words in the box and in the first paragraph, and any claim the money is back.
    expect(html).not.toContain(FAILURE);
    expect(html).not.toContain("being retried automatically");
    expect(html).not.toContain("Being processed");
    expect(html).not.toContain("refunded");
  });

  it("keeps the pending render's being-processed words", () => {
    const html = render(t, { refundPending: true, refundLine: "Being processed" });

    expect(html).toContain("Being processed");
    expect(html).not.toContain("Still owed");
    expect(html).not.toContain("has not gone back to you yet");
  });

  it("keeps the settled render's refunded words", () => {
    const html = render(t, { refunded: true, refundLine: "Refunded to your card" });

    expect(html).toContain("Refunded to your card");
    expect(html).not.toContain("Still owed");
    expect(html).not.toContain("has not gone back to you yet");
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

  it("titles every arm with the same neutral document title, never \"and Refunded\"", () => {
    // The title is neutral on purpose. The subject names the arm, and a per-arm title
    // is one more surface that goes false when an arm is added or its meaning shifts.
    // The fixed "Order Cancelled and Refunded" said the one thing the manual, pending
    // and not-sent arms cannot say.
    const titleOf = (flags: Record<string, any>) =>
      /<title>([^<]*)<\/title>/.exec(render(t, flags))?.[1];

    const arms: Array<Record<string, any>> = [
      { refunded: true },
      { refundManual: true },
      { refundPending: true },
      { refundManual: false },
      {},
    ];
    for (const flags of arms) {
      expect(titleOf(flags)).toBe("Order Cancelled - Bingo");
      expect(titleOf(flags)).not.toMatch(/Refunded/);
    }
  });
});
