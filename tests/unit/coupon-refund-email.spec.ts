// The coupon refusal's email, rendered rather than mocked. sendEmail is a mock
// in the specs that drive the refund path, so nothing there renders these lines:
// a wrong variable, or one the branch stops passing, ships green and reaches the
// buyer as a blank line. The data object here is the branch's own.
import * as fs from "fs";
import * as path from "path";
import ejs from "ejs";
import { refundLineFor } from "../../packages/utils/refund-copy";

const templatePath = path.join(
  __dirname,
  "../../packages/mail/templates/order-coupon-unavailable-refund.ejs",
);
const source = () => fs.readFileSync(templatePath, "utf8");

// What tellBuyerAboutTheRefund passes for this reason, including the two fields
// that differ between a confirmed refund and one still being processed.
const data = (extra: Record<string, any> = {}) => ({
  name: "Zeyad",
  product: "One of the items in your order",
  coupon: "SAVE10",
  orderIds: ["order-1", "order-2"],
  amount: "90.00",
  refunded: true,
  refundLine: "Refunded to your card",
  // The waiting-time sentence, from the same builder the order page uses.
  refundSentence: refundLineFor("refunded"),
  ...extra,
});

const render = (extra: Record<string, any> = {}) => ejs.render(source(), data(extra));

describe("the coupon refusal's email", () => {
  it("says why the order was cancelled and that the full price was not charged", () => {
    const html = render();

    expect(html).toContain("The discount code on your order could no longer be applied");
    expect(html).toContain("We did not charge you the full price instead");
    expect(html).toContain("SAVE10");
    expect(html).toContain("90.00 EGP");
    expect(html).toContain("#order-1, #order-2");
    expect(html).toContain("Refunded to your card");
  });

  it("does not tell the buyer an item sold out", () => {
    const html = render();

    expect(html).not.toMatch(/sold out/i);
    expect(html).not.toMatch(/finding the item/i);
  });

  it("renders the unconfirmed refund without promising the money has arrived", () => {
    const html = render({ refunded: false, refundLine: "Being processed" });

    expect(html).toContain("Your refund is being processed");
    expect(html).toContain("Being processed");
    // The promise the confirmed copy makes must not appear when it is not true.
    expect(html).not.toContain("refunded your payment in full");
    expect(html).toContain("being retried automatically");
  });

  it("leaves no empty label when the branch passes no coupon", () => {
    const html = render({ coupon: null });

    expect(html).not.toContain("Discount code:");
  });
});
