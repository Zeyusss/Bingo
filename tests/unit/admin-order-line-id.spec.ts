// The admin order detail carries each line's id; the buyer's and the seller's do not.
//
// A case decision names the lines a refund gives back, and the admin's form has to be
// able to name them. The id is added to the admin arm of the per-audience item
// projection rather than to the shared view, because that view is the buyer's and the
// seller's payload too and an internal line id in front of a buyer is a widening of an
// external surface for an internal need.
jest.mock("@packages/libs/prisma", () => ({ __esModule: true, default: {} }));
// The projection is a plain object builder; the controller module it lives in also
// builds a Stripe client at import time, which needs a key this test does not have
// and does not exercise.
jest.mock("stripe", () => ({
  __esModule: true,
  default: class Stripe {
    constructor() {}
  },
}));

import { orderItemView } from "../../apps/order-service/src/controllers/order/orders";

describe("the order line projection", () => {
  it("gives the admin the line id", () => {
    expect(orderItemView("admin")).toMatchObject({ id: true, productId: true, quantity: true, price: true });
  });

  it("does not give the buyer or the seller one", () => {
    expect(orderItemView("buyer")).not.toHaveProperty("id");
    expect(orderItemView("seller")).not.toHaveProperty("id");
    // The seller keeps the personalisation, which is theirs alone.
    expect(orderItemView("seller")).toHaveProperty("personalizationData");
    expect(orderItemView("admin")).not.toHaveProperty("personalizationData");
  });
});
