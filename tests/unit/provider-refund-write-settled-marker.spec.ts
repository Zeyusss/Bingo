// A provider-confirmed close has to move the settled marker, not only the committed figure.
//
// `refundedMinor` is what the record says went back; `refundSettledMinor` is what the
// provider has confirmed moved, and it is the column revenue subtracts. The reconciliation
// clear and the order-expiry close both write through providerRefundWrite, and it wrote the
// committed figure while leaving the marker alone. On a row with no marker the reader's own
// fallback hides that - a status of `refunded` reads the committed figure as the marker, so
// the two agree by construction and a green suite sits over it indefinitely. On a row that
// already carries a LOWER marker it does not hide it: the committed figure ends at the total,
// the marker stays at the earlier partial, and nothing raises it afterwards.
//
// So the cases that can prove the fix start from a row that already carries a marker. The
// markerless shape that would pass either way is the narrower one - markerless with a status of
// `refunded`, where the helper assigns the committed figure by construction and the reader's own
// fallback agrees with it. A markerless row whose status is not `refunded` is not that shape: the
// helper sets the marker from the amount that moved, and the code before this patch wrote no
// marker at all, so case 4 below fails without the fix. It is kept for that reason and is not a
// duplicate of case 1.
jest.mock("@packages/libs/prisma", () => ({ __esModule: true, default: { orders: {} } }));

import { providerRefundWrite } from "../../apps/order-service/src/utils/reconciliation-refund-write";

describe("a provider-confirmed refund write", () => {
  it("raises a lower marker to the figure it records, rather than leaving the partial behind", () => {
    const write = providerRefundWrite({
      recordedMinor: 5000,
      refundedMinor: 5000,
      currentSettledMinor: 2000,
      statusBefore: "refunded",
      now: new Date("2026-12-11T00:00:00Z"),
    });

    // The committed figure was already at the total, so this write records no new money...
    expect(write.recordsMoney).toBe(false);
    // ...and the marker still ends where the money ended: the helper increments an
    // existing marker by what is left between it and the figure this write records,
    // which is the same arithmetic every other settled write uses.
    expect(write.data.refundSettledMinor).toEqual({ increment: 3000 });
    expect(write.data.refundSettledAt).toBeInstanceOf(Date);
  });

  it("raises the marker in the arm that does record money", () => {
    const write = providerRefundWrite({
      recordedMinor: 3000,
      refundedMinor: 5000,
      currentSettledMinor: 1000,
      statusBefore: "pending",
      now: new Date("2026-12-11T00:00:00Z"),
    });

    expect(write.recordsMoney).toBe(true);
    expect(write.data.refundedMinor).toBe(5000);
    expect(write.data.refundSettledMinor).toEqual({ increment: 4000 });
  });

  it("never moves the marker backwards on a row whose marker is already at the figure", () => {
    const write = providerRefundWrite({
      recordedMinor: 5000,
      refundedMinor: 5000,
      currentSettledMinor: 5000,
      statusBefore: "refunded",
      now: new Date("2026-12-11T00:00:00Z"),
    });

    expect(write.data.refundSettledMinor).toEqual({ increment: 0 });
  });

  it("sets an absent marker on a row whose status does not say the money is back", () => {
    const write = providerRefundWrite({
      recordedMinor: 3000,
      refundedMinor: 5000,
      currentSettledMinor: null,
      statusBefore: "pending",
      now: new Date("2026-12-11T00:00:00Z"),
    });

    expect(write.data.refundSettledMinor).toBe(5000);
  });

  it("records the refunds the reading named, in the marker and in both where arms", () => {
    // The ids are what make a lowering possible: without them the marker counts money nothing
    // can name, and a refund the provider fails afterwards keeps counting as settled.
    const write = providerRefundWrite({
      recordedMinor: 0,
      refundedMinor: 5000,
      currentSettledMinor: 0,
      statusBefore: "pending",
      now: new Date("2026-12-11T00:00:00Z"),
      refundIds: ["re_1", "re_2"],
    });

    expect(write.data.refundSettledIds).toEqual({ push: ["re_1", "re_2"] });
    // One top-level NOT over both lists: Prisma's list filters have no `not` of their own, so a
    // field-level one would type-check against an `any` client and match nothing at run time.
    const where = JSON.stringify(write.where);
    expect(where).toContain('"refundSettledIds":{"hasSome":["re_1","re_2"]}');
    expect(where).toContain('"refundFailedIds":{"hasSome":["re_1","re_2"]}');
    expect(where).toContain('"NOT"');
  });

  it("refuses an id the provider already reported failed, so a failed refund is never recorded again", () => {
    // The clause this case exists for is the failed list, not the settled one: a refund the
    // provider failed must not be counted by a later write, and dropping that clause leaves every
    // other case in this file green because none of them carries a tombstone. Removing it reds
    // this one and nothing else, which is what makes it the pin rather than a restatement.
    const write = providerRefundWrite({
      recordedMinor: 0,
      refundedMinor: 5000,
      currentSettledMinor: 0,
      statusBefore: "pending",
      now: new Date("2026-12-11T00:00:00Z"),
      refundIds: ["re_1"],
    });

    const where = JSON.stringify(write.where);
    expect(where).toContain('{"NOT":[{"refundFailedIds":{"hasSome":["re_1"]}}]}');
    expect(where).toContain('{"NOT":[{"refundSettledIds":{"hasSome":["re_1"]}}]}');
  });

  it("claims nothing when the caller has no reading to name the refunds from", () => {
    // The order-expiry decision folds from the row alone: no ids, no claim, and its write is
    // exactly what it was. A failure then cannot lower money this write could not name.
    const write = providerRefundWrite({
      recordedMinor: 0,
      refundedMinor: 5000,
      currentSettledMinor: 0,
      statusBefore: "pending",
      now: new Date("2026-12-11T00:00:00Z"),
    });

    expect(write.data).not.toHaveProperty("refundSettledIds");
    expect(JSON.stringify(write.where)).not.toContain("NOT");
  });
});
