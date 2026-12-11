// The three refund emails, rendered rather than mocked, in the three arms each of
// them renders: settled, provider-accepted-but-unsettled, and everything else. The
// path specs mock sendEmail, so nothing there renders a line: a branch the caller
// stops passing, or a sentence that stops being true, ships green.
//
// The arms are not two, because `refunded: false` is not one state. processRefund
// answers it for a refund call that threw (the money did not move), for the two
// manual arms that return without throwing (Paymob, and a row with no
// paymentIntentId), and for a refund the provider accepted but has not settled (the
// money is on its way). Only the last carries pending:true, and only it takes the
// pending arm below. The two manual arms still land on the retry sentence, which is
// row 1362's question, not this one's.
import * as fs from "fs";
import * as path from "path";
import ejs from "ejs";
import { refundLineFor } from "../../packages/utils/refund-copy";

const template = (name: string) =>
  fs.readFileSync(
    path.join(__dirname, `../../packages/mail/templates/${name}.ejs`),
    "utf8",
  );

const templates: Array<{ name: string; extra: Record<string, any> }> = [
  { name: "order-out-of-stock-refund", extra: { product: "Blue kettle" } },
  { name: "order-coupon-unavailable-refund", extra: { coupon: "SAVE10" } },
  { name: "order-cancelled-seller-unavailable", extra: {} },
];

// What tellBuyerAboutTheRefund passes, for each state.
const data = (refunded: boolean, refundPending: boolean, extra: Record<string, any>) => ({
  name: "Zeyad",
  orderIds: ["order-1"],
  amount: "120.00",
  refunded,
  // The sender's own choice, mirrored: the throw arm's box does not say "Being processed".
  refundLine: refunded ? "Refunded to your card" : refundPending ? "Being processed" : "Not confirmed yet",
  refundSentence: refundLineFor("refunded"),
  refundPending,
  ...extra,
});

const render = (
  t: { name: string; extra: Record<string, any> },
  refunded: boolean,
  refundPending: boolean,
) => ejs.render(template(t.name), data(refunded, refundPending, t.extra));

// The sentence that is only true when the refund call threw.
const FAILURE = "We could not confirm the refund with our payment provider on the first try";

describe.each(templates)("$name", (t) => {
  it("tells the buyer the money is back when it settled", () => {
    const html = render(t, true, false);

    expect(html).toContain("5 to 10 business days");
    expect(html).not.toContain(FAILURE);
  });

  it("does not tell the buyer we could not confirm a refund the provider has", () => {
    const html = render(t, false, true);

    // The order was cancelled and the refund is on its way: both still true.
    expect(html).toContain("Being processed");
    expect(html).toContain("You do not need to do anything.");
    // The two claims that are false while the provider holds the refund.
    expect(html).not.toContain(FAILURE);
    expect(html).not.toContain("being retried automatically");
    // And nothing that promises the money has arrived.
    expect(html).not.toContain("5 to 10 business days");
  });

  it("still says the refund is being retried when the call threw", () => {
    const html = render(t, false, false);

    expect(html).toContain(FAILURE);
    expect(html).toContain("being retried automatically");
    expect(html).toContain("You do not need to do anything.");
    // Row 1389: the box on this arm says only what is certain. The paragraph still says
    // the refund is being retried, which is row 1391's to fix, not this cut's.
    expect(html).toContain("Not confirmed yet");
  });

  it("renders the failure arm for a caller that never passes the pending flag", () => {
    // Every existing render of these templates, and any future one, omits it:
    // the template must not throw on it, and must not read as a pending refund.
    const html = ejs.render(template(t.name), {
      name: "Zeyad",
      orderIds: ["order-1"],
      amount: "120.00",
      refunded: false,
      refundLine: "Being processed",
      ...t.extra,
    });

    expect(html).toContain(FAILURE);
  });
});
