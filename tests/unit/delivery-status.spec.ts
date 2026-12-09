// Rows 892 and 893. Both screens used to ask a list a question it could not
// answer: the seller's stepper took `statuses.indexOf(order.deliveryStatus)` and
// the buyer's card fell back to a word the server never writes. This pins the
// total answer those two now read from, so a status added to the vocabulary
// later cannot fall through either screen again.
import {
  DELIVERY_STATUSES,
  DELIVERY_STEPS,
  DELIVERY_PROGRESS,
  DELIVERY_CLASS,
  deliveryProgressOf,
  deliveryLabelOf,
  deliveryClassOf,
  deliveryStatusOrOrdered,
  isDeliveryInProgress,
  type DeliveryStatus,
} from "@packages/utils/delivery-status";

describe("the delivery vocabulary", () => {
  it("keeps every step inside the vocabulary", () => {
    for (const step of DELIVERY_STEPS) {
      expect(DELIVERY_STATUSES).toContain(step);
    }
  });

  it("does not call a cancellation a step", () => {
    expect(DELIVERY_STEPS as readonly string[]).not.toContain("Cancelled");
    expect(DELIVERY_STATUSES).toContain("Cancelled");
  });
});

describe("deliveryProgressOf", () => {
  it("answers every member of the vocabulary with something defined", () => {
    for (const status of DELIVERY_STATUSES) {
      const answer = deliveryProgressOf(status);
      expect(answer).toBeDefined();
      expect(["step", "cancelled", "unrecognised"]).toContain(answer.kind);
    }
  });

  it("has an entry for every member, so a new status fails to compile rather than falling through", () => {
    for (const status of DELIVERY_STATUSES) {
      expect(DELIVERY_PROGRESS[status]).toBeDefined();
    }
    expect(Object.keys(DELIVERY_PROGRESS).sort()).toEqual([...DELIVERY_STATUSES].sort());
  });

  it("answers cancelled for Cancelled rather than an index of -1", () => {
    expect(deliveryProgressOf("Cancelled")).toEqual({ kind: "cancelled" });
  });

  it("places each step at its own position", () => {
    expect(deliveryProgressOf("Ordered")).toEqual({ kind: "step", index: 0, label: "Ordered" });
    expect(deliveryProgressOf("Packed")).toEqual({ kind: "step", index: 1, label: "Packed" });
    expect(deliveryProgressOf("Shipped")).toEqual({ kind: "step", index: 2, label: "Shipped" });
    expect(deliveryProgressOf("Out for Delivery")).toEqual({ kind: "step", index: 3, label: "Out for Delivery" });
    expect(deliveryProgressOf("Delivered")).toEqual({ kind: "step", index: 4, label: "Delivered" });
  });

  it("answers unrecognised for a string nobody has written, without throwing", () => {
    expect(deliveryProgressOf("Processing")).toEqual({ kind: "unrecognised" });
    expect(deliveryProgressOf("cancelled")).toEqual({ kind: "unrecognised" });
  });

  it("reads an absent status as Ordered, which is what every consumer already did", () => {
    expect(deliveryProgressOf(null)).toEqual({ kind: "step", index: 0, label: "Ordered" });
    expect(deliveryProgressOf(undefined)).toEqual({ kind: "step", index: 0, label: "Ordered" });
  });
});

describe("deliveryLabelOf", () => {
  it("gives every member of the vocabulary its own word", () => {
    for (const status of DELIVERY_STATUSES) {
      expect(deliveryLabelOf(status)).toBe(status);
    }
  });

  it("says Packed is Packed rather than the default word", () => {
    expect(deliveryLabelOf("Packed")).toBe("Packed");
  });

  it("does not invent a status for a row that has none", () => {
    expect(deliveryLabelOf(null)).toBe("Ordered");
    expect(deliveryLabelOf(undefined)).toBe("Ordered");
    expect(deliveryLabelOf(null)).not.toBe("Processing");
  });

  it("says so when a stored value is not in the vocabulary", () => {
    expect(deliveryLabelOf("Processing")).toBe("Status not recognised");
  });
});

describe("deliveryClassOf", () => {
  it("has a class for every member of the vocabulary", () => {
    for (const status of DELIVERY_STATUSES) {
      expect(DELIVERY_CLASS[status]).toBeTruthy();
    }
    expect(Object.keys(DELIVERY_CLASS).sort()).toEqual([...DELIVERY_STATUSES].sort());
  });

  it("gives Packed and Out for Delivery their own colours rather than the default grey", () => {
    const grey = DELIVERY_CLASS.Ordered;
    expect(deliveryClassOf("Packed")).not.toBe(grey);
    expect(deliveryClassOf("Out for Delivery")).not.toBe(grey);
  });

  it("keeps the words and the colours in one table", () => {
    expect(deliveryClassOf("Delivered")).toBe(DELIVERY_CLASS.Delivered);
    expect(deliveryClassOf(null)).toBe(DELIVERY_CLASS.Ordered);
    expect(deliveryClassOf("Processing")).toBe(DELIVERY_CLASS.Ordered);
  });
});

describe("deliveryStatusOrOrdered", () => {
  it("returns the status when it is in the vocabulary and Ordered when it is absent", () => {
    for (const status of DELIVERY_STATUSES) {
      expect(deliveryStatusOrOrdered(status)).toBe(status);
    }
    expect(deliveryStatusOrOrdered(null)).toBe<DeliveryStatus>("Ordered");
    expect(deliveryStatusOrOrdered(undefined)).toBe<DeliveryStatus>("Ordered");
  });
});

// Row 892/893 follow-up. The three readers above used to write "Ordered" each on
// their own, so the answer for an absent status was three answers that happened
// to agree. They now read it from deliveryStatusOrOrdered, and this pins that all
// four agree for every shape an absent status arrives in.
describe("the absent answer", () => {
  it.each([
    ["null", null],
    ["undefined", undefined],
    ["the empty string", ""],
  ])("is one answer across the four functions for %s", (_name, value) => {
    expect(deliveryStatusOrOrdered(value)).toBe<DeliveryStatus>("Ordered");
    expect(deliveryLabelOf(value)).toBe("Ordered");
    expect(deliveryClassOf(value)).toBe(DELIVERY_CLASS.Ordered);
    expect(deliveryProgressOf(value)).toEqual(DELIVERY_PROGRESS.Ordered);
  });
});

describe("isDeliveryInProgress", () => {
  it("counts the deliveries that are still ahead of the buyer", () => {
    expect(isDeliveryInProgress("Ordered")).toBe(true);
    expect(isDeliveryInProgress("Packed")).toBe(true);
    expect(isDeliveryInProgress("Shipped")).toBe(true);
    expect(isDeliveryInProgress("Out for Delivery")).toBe(true);
    expect(isDeliveryInProgress(null)).toBe(true);
  });

  it("does not count a delivered or a cancelled order", () => {
    expect(isDeliveryInProgress("Delivered")).toBe(false);
    expect(isDeliveryInProgress("Cancelled")).toBe(false);
  });
});
