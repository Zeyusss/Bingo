// Row 240: the unresolved-intent digest named orders an admin could not open.
//
// The digest's filter keeps soft-deleted orders in on purpose - a stranded
// intent is a person's problem whether or not the row is hidden - but it used
// to print them exactly like a live one. The admin order list starts from
// { isDeleted: false } (controllers/order/orders.ts, getAdminOrders), so an
// operator who clicked through from the digest and searched the id found
// nothing, which reads as "this order does not exist" and sends them looking
// for a bug instead of the money.
//
// The fix marks the row rather than dropping it, so these tests pin both
// halves: the soft-deleted order is still named, and it is named as one.
import { reportUnresolvedIntents } from "../../apps/order-service/src/jobs/lifecycle-alerts";
import { asPrismaClient } from "../helpers/interactive-transaction-fixture";

// The digests take the caller's logger so a digest that was not written leaves a
// line. These cases are not about that line, so they pass one that records
// nothing; the seam itself is covered in admin-recipient-filter.spec.ts.
const quietLog = () => ({ warning: jest.fn(), info: jest.fn(), error: jest.fn() });


// The exact text the digest must carry. Written out here rather than imported:
// the marker is the contract this test exists to hold, and importing it from
// the code under test would let the two drift together.
const SOFT_DELETED_MARKER = "[soft-deleted: not in the order list]";

const NOW = Date.parse("2026-12-06T03:00:00.000Z");

const makeDb = (orders: any[]) => {
  const created: any[] = [];
  const db = {
    orders: {
      count: jest.fn().mockResolvedValue(orders.length),
      findMany: jest.fn().mockResolvedValue(orders),
    },
    users: { findMany: jest.fn().mockResolvedValue([{ id: "admin-1" }]) },
    notifications: {
      findFirst: jest.fn().mockResolvedValue(null),
      create: jest.fn(async ({ data }: any) => {
        created.push(data);
        return {};
      }),
    },
  };
  return { db, created };
};

const messageOf = (created: any[]) => String(created[0]?.message ?? "");

describe("unresolved intent digest names a soft-deleted order (row 240)", () => {
  it("marks the soft-deleted order and leaves the live one unmarked", async () => {
    const { db, created } = makeDb([
      { id: "live-order", paymentIntentId: "pi_live", isDeleted: false },
      { id: "deleted-order", paymentIntentId: "pi_deleted", isDeleted: true },
    ]);

    await reportUnresolvedIntents(asPrismaClient(db), quietLog(), NOW);

    const message = messageOf(created);
    // Named, not dropped: the intent reference is the only handle left on a row
    // the order list cannot show.
    expect(message).toContain("deleted-order (pi_deleted)");
    expect(message).toContain(`deleted-order (pi_deleted) ${SOFT_DELETED_MARKER}`);
    // And the digest says what the marker means, so the click-through is not
    // read as an order that does not exist.
    expect(message).toContain("not in the order list");
    // No advice about how to resolve it: no admin route takes a payment intent
    // id, and provider access is not something this code can promise. What it
    // can say is that the reference is all the digest has.
    expect(message).toContain("cannot be opened there");
    expect(message).toContain("only reference this digest carries");
    // The live order carries no marker of its own.
    expect(message).toContain("live-order (pi_live)");
    expect(message).not.toContain("live-order (pi_live) [");
  });

  it("says nothing about soft deletion when every named order is live", async () => {
    const { db, created } = makeDb([
      { id: "live-order", paymentIntentId: "pi_live", isDeleted: false },
    ]);

    await reportUnresolvedIntents(asPrismaClient(db), quietLog(), NOW);

    const message = messageOf(created);
    expect(message).toContain("live-order (pi_live)");
    expect(message).not.toContain("soft-deleted");
  });
});
