// A seller picks a day on a calendar and the list is filtered by it.
//
// `new Date("2026-01-01")` is UTC midnight, and `setHours(0,0,0,0)` reads the process clock - which
// runs UTC here, exactly as it does in production. So a "1 January" filter began and ended two hours
// late (three in summer) and the payments recorded in those hours landed on the wrong side of it: a
// payment at 00:30 Cairo on 1 January was missing from that day and present in 31 December's. The
// seller reads the screen and the day they chose, so the boundary belongs to the marketplace's clock.
//
// The jest unit config sets `process.env.TZ = "UTC"`, which is the only zone this bug is visible in:
// run in Cairo, the old code and the new agree. That is why the assertions below are instants.
// The controller imports the client at module load; this case is about the where it builds.
jest.mock("@packages/libs/prisma", () => ({ __esModule: true, default: {} }));

import { buildSellerPaymentsWhere } from "../../apps/order-service/src/controllers/order/seller-payments";
import { dayBoundsIn } from "@packages/utils/day-window";

// The shop is the second argument, not a field of the query: the helper reads it as its own
// parameter and puts it in the where itself. Passing it inside the query object compiled only
// because the `as any` sat on the argument rather than on the call, so tsc never saw that the
// call had one argument where the signature has two - the shape this spec was handed in with.
const boundsOf = (from?: string, to?: string) =>
  buildSellerPaymentsWhere({ dateFrom: from, dateTo: to }, "shop-1") as any;

describe("a seller's calendar day, resolved in the marketplace's zone", () => {
  it("starts the day at Cairo midnight, not at UTC midnight", () => {
    const { where } = boundsOf("2026-01-01", "2026-01-01");

    // 2026-01-01 00:00 in Cairo is 2025-12-31 22:00Z. The old code answered 2026-01-01T00:00Z here.
    expect(where.createdAt.gte.toISOString()).toBe("2025-12-31T22:00:00.000Z");
    expect(where.createdAt.lte.toISOString()).toBe("2026-01-01T21:59:59.999Z");
    // And the filter still narrows to the shop it was asked about. Asserted here rather than left
    // to the endpoint's cases: a builder that took the shop and dropped it would answer every
    // payment in the marketplace, and every date assertion above would still pass.
    expect(where.shopId).toBe("shop-1");
  });

  it("follows the offset the zone is on, not a fixed two hours", () => {
    // Egypt is on +3 in July, so the same civil day starts at 21:00Z the evening before. A hardcoded
    // +2 would be an hour wrong for half the year, which is the reason the zone is read, not assumed.
    const { where } = boundsOf("2026-07-01", "2026-07-01");
    expect(where.createdAt.gte.toISOString()).toBe("2026-06-30T21:00:00.000Z");
    expect(where.createdAt.lte.toISOString()).toBe("2026-07-01T20:59:59.999Z");
  });

  it("puts a payment made just after Cairo midnight on the day the seller chose", () => {
    // 00:30 on 1 January in Cairo, as it is stored. This is the figure that used to move: it was
    // outside the 1 January filter and inside 31 December's.
    const paidAt = new Date("2025-12-31T22:30:00.000Z");
    const inside = (from: string, to: string) => {
      const { where } = boundsOf(from, to);
      return (
        paidAt.getTime() >= where.createdAt.gte.getTime() &&
        paidAt.getTime() <= where.createdAt.lte.getTime()
      );
    };

    expect(inside("2026-01-01", "2026-01-01")).toBe(true);
    expect(inside("2025-12-31", "2025-12-31")).toBe(false);
  });

  it("keeps an open-ended filter open, and refuses a value it cannot read", () => {
    expect(boundsOf("2026-01-01").where.createdAt.lte).toBeUndefined();
    expect(boundsOf(undefined, "2026-01-01").where.createdAt.gte).toBeUndefined();
    // A filter that silently dropped its own date would answer with the whole table, which reads as
    // every payment the shop ever took.
    expect(boundsOf("2026-02-31")).toEqual({ error: "Invalid dateFrom value" });
  });

  it("hands the helper a bare date and gets instants back, in either zone", () => {
    // The helper is the one place this arithmetic lives, so its shape is asserted directly: it takes
    // the strings a date input posts, and a `Date` argument is not a shape it accepts - the only way
    // to build one from a bare date is the read that caused this.
    expect(dayBoundsIn("Africa/Cairo", "2026-01-01", "2026-01-01").gte?.toISOString()).toBe(
      "2025-12-31T22:00:00.000Z",
    );
    expect(dayBoundsIn("UTC", "2026-01-01", "2026-01-01").gte?.toISOString()).toBe(
      "2026-01-01T00:00:00.000Z",
    );
  });
});
