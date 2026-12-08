// The three facts the queue carries about the account it would pay.
//
// The join is pure and given the rows the controller already fetched, so what is tested here
// is what an admin reads on the screen that releases money: how old the destination is, the
// name on the account, and whether that account has been checked. A destination whose row is
// gone has to read as absent in all three - a missing name must not read as "no name on the
// account", and a missing state must not read as "unchecked", because the screen refuses a
// payout on an unchecked account and would then refuse one over a failed read.
import { attachDestinationFacts } from "../../apps/order-service/src/utils/withdrawal-queue-figures";

const rows = [
  { id: "w1", shopId: "shop_a", methodId: "m1" },
  { id: "w2", shopId: "shop_a", methodId: "m2" },
];

const destination = (over: Record<string, any> = {}) => ({
  id: "m1",
  createdAt: "2026-12-03T10:00:00.000Z",
  holderName: "Zeyad Mohamed Ali",
  verifiedStatus: "verified",
  ...over,
});

describe("attachDestinationFacts", () => {
  it("attaches when each destination was added", () => {
    const out = attachDestinationFacts(rows, [
      destination({ id: "m1", createdAt: "2026-12-03T10:00:00.000Z" }),
      destination({ id: "m2", createdAt: "2026-12-14T08:55:00.000Z" }),
    ]);
    expect(out.map((row) => row.destinationAddedAt)).toEqual([
      "2026-12-03T10:00:00.000Z",
      "2026-12-14T08:55:00.000Z",
    ]);
  });

  it("carries the name on the account, which is what the check is made against", () => {
    const out = attachDestinationFacts(
      [rows[0]],
      [destination({ holderName: "Zeyad Mohamed Ali" })],
    );
    expect(out[0].holderName).toBe("Zeyad Mohamed Ali");
  });

  it("carries the verification state, so an unchecked account is visible before the modal", () => {
    const out = attachDestinationFacts(
      rows,
      [destination({ id: "m1" }), destination({ id: "m2", verifiedStatus: "unverified" })],
    );
    expect(out.map((row) => row.destinationVerifiedStatus)).toEqual(["verified", "unverified"]);
  });

  it("reads null for a destination whose row is gone rather than inventing a fact", () => {
    const out = attachDestinationFacts(rows, [destination({ id: "m1" })]);
    expect(out[1].destinationAddedAt).toBeNull();
    expect(out[1].holderName).toBeNull();
    expect(out[1].destinationVerifiedStatus).toBeNull();
  });

  it("treats a destination with no created date as no age", () => {
    const out = attachDestinationFacts([rows[0]], [destination({ createdAt: null })]);
    expect(out[0].destinationAddedAt).toBeNull();
  });

  it("keeps the rest of the row untouched, and takes the method id off it", () => {
    const out = attachDestinationFacts(
      [{ id: "w1", shopId: "shop_a", methodId: "m1", amountMinor: 45000 }],
      [destination()],
    );
    expect(out[0]).toMatchObject({ id: "w1", amountMinor: 45000 });
    expect("methodId" in out[0]).toBe(false);
  });

  it("returns nothing for an empty queue", () => {
    expect(attachDestinationFacts([], [destination()])).toEqual([]);
  });
});
