// Row 220: the order confirmation used to promise something the codebase does
// not send and quote a delivery window no shop committed to.
//
// It said "We'll send you a shipping confirmation once your order is on its way"
// - there is no such template among the thirteen, and the job sends only this
// one - and "Expected delivery: 3-5 business days", which is a platform constant
// on a marketplace where each shop ships its own order and none of them records
// a date.
//
// The honest version renders the date when a shop set one, and otherwise says
// who ships. These assert both, and that neither sentence comes back.
import * as fs from "fs";
import * as path from "path";
import ejs from "ejs";

const templatePath = path.join(__dirname, "../../packages/mail/templates/order-confirmation.ejs");
const source = () => fs.readFileSync(templatePath, "utf8");

const baseData = () => ({
  name: "Zeyad",
  orderId: "order-1",
  orderDate: "6/12/2026",
  paymentMethod: "Credit Card",
  shippingAddress: "Zeyad, 1 Nile St, Cairo, Egypt, 11311",
  couponCode: null,
  subtotal: 300,
  discountAmount: 0,
  total: 300,
  orderItems: [
    { title: "Mug", quantity: 1, price: 300, selectedOptions: {} },
  ],
  orderTrackingUrl: "https://example.test/order/order-1",
  orderIds: ["order-1"],
  trackingLinks: [{ id: "order-1", url: "https://example.test/order/order-1" }],
});

const render = (extra: Record<string, any> = {}) =>
  ejs.render(source(), { ...baseData(), ...extra });

describe("the order confirmation's delivery line (row 220)", () => {
  it("promises no email the codebase does not send", () => {
    const text = source();
    expect(text).not.toMatch(/shipping confirmation/i);
    expect(text).not.toMatch(/we'll send you/i);
  });

  it("quotes no delivery window of its own", () => {
    expect(source()).not.toMatch(/3-5 business days/i);
    // And the rendered mail carries no invented estimate either.
    expect(render()).not.toMatch(/3-5 business days/i);
  });

  it("renders the date a shop set, when the order carries one", () => {
    const html = render({ estimatedDeliveryAt: "12 Dec 2026", shipsFromNote: "This order ships from Cairo Bazaar." });

    expect(html).toContain("Estimated delivery: 12 Dec 2026");
    expect(html).not.toContain("This order ships from");
  });

  it("names the shop that ships it when there is no date", () => {
    const html = render({ estimatedDeliveryAt: null, shipsFromNote: "This order ships from Cairo Bazaar." });

    expect(html).toContain("This order ships from Cairo Bazaar.");
    expect(html).not.toContain("Estimated delivery");
  });

  // The line must be absent, not empty: "Estimated delivery:" followed by
  // nothing reads as a promise that was made and lost.
  it("renders no delivery line at all when the date is empty", () => {
    for (const empty of ["", undefined, null]) {
      const html = render({ estimatedDeliveryAt: empty, shipsFromNote: "This order ships from Cairo Bazaar." });

      expect(html).not.toContain("Estimated delivery");
      expect(html).toContain("This order ships from Cairo Bazaar.");
    }
  });

  it("still says how to track the order", () => {
    expect(render({ shipsFromNote: "Each shop sends its own delivery." })).toContain(
      "You can track your order status in your account dashboard",
    );
    expect(render()).toContain("Track My Order");
  });
});
