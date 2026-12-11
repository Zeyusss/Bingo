// The admin order detail carries each line's id; the buyer's and the seller's do not.
//
// A case decision names the lines a refund gives back, and the admin's form has to be able
// to name them. The id is added to the DETAIL's item view, not to the per-audience item
// projection, and that distinction is the point of this file: the audience projection is
// read by every admin surface, including the recent-orders list, which has no form and no
// use for a line id. Widening the audience arm put a key on that list's items and reddened
// tests/unit/order-projection.spec.ts:864, which pins that list's exact keys. So this file
// pins both facts, and the projection spec keeps owning the list.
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

import {
  orderDetailItemView,
  orderItemView,
} from "../../apps/order-service/src/controllers/order/orders";

describe("the order detail's line items", () => {
  it("give the admin the line id", () => {
    expect(orderDetailItemView("admin")).toMatchObject({
      id: true,
      productId: true,
      quantity: true,
      price: true,
    });
  });

  it("do not give the buyer or the seller one", () => {
    expect(orderDetailItemView("buyer")).not.toHaveProperty("id");
    expect(orderDetailItemView("seller")).not.toHaveProperty("id");
    // The seller keeps the personalisation, which is theirs alone.
    expect(orderDetailItemView("seller")).toHaveProperty("personalizationData");
    expect(orderDetailItemView("admin")).not.toHaveProperty("personalizationData");
  });
});

describe("the per-audience line projection the lists read", () => {
  it("carries no line id on any arm, because a list has nothing to name", () => {
    // The admin's recent-orders list reads this arm and pins its exact keys
    // (tests/unit/order-projection.spec.ts:864). A line id there is a field with no reader.
    expect(orderItemView("admin")).not.toHaveProperty("id");
    expect(orderItemView("buyer")).not.toHaveProperty("id");
    expect(orderItemView("seller")).not.toHaveProperty("id");
  });

  it("keeps the seller's personalisation, which is theirs alone", () => {
    expect(orderItemView("seller")).toHaveProperty("personalizationData");
    expect(orderItemView("admin")).not.toHaveProperty("personalizationData");
  });
});
