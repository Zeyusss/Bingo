import { attachDestinationAge } from "../../apps/order-service/src/utils/withdrawal-queue-figures";

const rows = [
  { id: "w1", shopId: "shop_a", methodId: "m1" },
  { id: "w2", shopId: "shop_a", methodId: "m2" },
];

describe("attachDestinationAge", () => {
  it("attaches when each destination was added", () => {
    const out = attachDestinationAge(rows, [
      { id: "m1", createdAt: "2026-12-03T10:00:00.000Z" },
      { id: "m2", createdAt: "2026-12-14T08:55:00.000Z" },
    ]);
    expect(out.map((row) => row.destinationAddedAt)).toEqual([
      "2026-12-03T10:00:00.000Z",
      "2026-12-14T08:55:00.000Z",
    ]);
  });

  it("reads null for a destination whose row is gone rather than inventing an age", () => {
    const out = attachDestinationAge(rows, [{ id: "m1", createdAt: "2026-12-03T10:00:00.000Z" }]);
    expect(out[1].destinationAddedAt).toBeNull();
  });

  it("treats a destination with no created date as no age", () => {
    const out = attachDestinationAge(rows, [{ id: "m1", createdAt: null }]);
    expect(out[0].destinationAddedAt).toBeNull();
  });

  it("keeps the rest of the row untouched", () => {
    const out = attachDestinationAge(
      [{ id: "w1", shopId: "shop_a", methodId: "m1", amountMinor: 45000 }],
      [{ id: "m1", createdAt: "2026-12-03T10:00:00.000Z" }],
    );
    expect(out[0]).toMatchObject({ id: "w1", amountMinor: 45000 });
    expect("methodId" in out[0]).toBe(false);
  });

  it("returns nothing for an empty queue", () => {
    expect(attachDestinationAge([], [{ id: "m1", createdAt: "2026-12-03T10:00:00.000Z" }])).toEqual(
      [],
    );
  });
});
