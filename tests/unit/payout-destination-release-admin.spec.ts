// Clearing one destination's hold, from the admin side.
//
// It is a DATE WRITE, not a switch. The hold is `payableAfter` on the destination row, and releasing
// it sets that date to now - so this cannot open a door: the withdrawals switch still decides whether
// money may leave and the cap still decides how much. What it can do is unblock a seller who changed
// their wallet and needs the money today, and the row it leaves behind says who did it and what the
// date was before.
jest.mock("@packages/libs/prisma", () => ({
  __esModule: true,
  default: {
    seller_payout_methods: { findUnique: jest.fn(), updateMany: jest.fn() },
  },
}));
jest.mock("../../apps/admin-service/src/utils/admin-audit", () => ({
  auditAdminAction: jest.fn(async () => undefined),
}));

import prisma from "@packages/libs/prisma";
import { auditAdminAction } from "../../apps/admin-service/src/utils/admin-audit";
import { releasePayoutDestinationHold } from "../../apps/admin-service/src/controllers/admin/payout-destination-release";

const db = prisma as any;
const METHOD = "0123456789abcdef01234568";
const HOUR = 60 * 60 * 1000;

beforeEach(() => {
  jest.clearAllMocks();
  db.seller_payout_methods.findUnique.mockReset();
  db.seller_payout_methods.updateMany.mockReset();
  // The compare-and-swap wins by default: the row still carries the date this handler read.
  db.seller_payout_methods.updateMany.mockResolvedValue({ count: 1 });
});

const makeRes = () => {
  const res: any = {};
  res.status = jest.fn(() => res);
  res.json = jest.fn(() => res);
  return res;
};

const release = async () => {
  const res = makeRes();
  await releasePayoutDestinationHold(
    { params: { methodId: METHOD } } as any,
    res,
    jest.fn(),
  );
  return res;
};

it("moves the date to now, and records the date it replaced", async () => {
  const held = new Date(Date.now() + 18 * HOUR);
  db.seller_payout_methods.findUnique.mockResolvedValue({
    id: METHOD,
    shopId: "shop-1",
    sellerId: "seller-7",
    type: "vodafone",
    payableAfter: held,
    archivedAt: null,
  });

  const res = await release();

  expect(res.status).toHaveBeenCalledWith(200);
  expect(res.json.mock.calls[0][0]).toMatchObject({ success: true, released: true });
  // The write is conditional on the date it read, so a hold written between the read and this write
  // is not released by a handler that never saw it.
  expect(db.seller_payout_methods.updateMany).toHaveBeenCalledWith({
    where: { id: METHOD, payableAfter: held },
    data: { payableAfter: expect.any(Date) },
  });

  const [, action, target, metadata] = (auditAdminAction as jest.Mock).mock.calls[0];
  expect(action).toBe("seller.payout_destination_release");
  // The seller, not the shop: the trail is filtered on targetType and targetId, so a row filed under
  // the shop is one that a search for this seller cannot find.
  expect(target).toMatchObject({ type: "seller", id: "seller-7" });
  expect(target.id).not.toBe("shop-1");
  expect(metadata.methodId).toBe(METHOD);
  // The old date is the half that says how much of the hold was skipped, and it is gone from the row
  // once this write lands - so it has to be in the trail.
  expect(new Date(metadata.from).getTime()).toBe(held.getTime());
  expect(metadata.wasHeldUntil).toBeTruthy();
});

it("records nothing and writes nothing when the destination was already open", async () => {
  // The trail records releases, not presses - the same rule the withdrawals switch follows.
  db.seller_payout_methods.findUnique.mockResolvedValue({
    id: METHOD,
    shopId: "shop-1",
    type: "vodafone",
    payableAfter: new Date(Date.now() - HOUR),
    archivedAt: null,
  });

  const res = await release();

  expect(res.json.mock.calls[0][0]).toMatchObject({ success: true, released: false });
  expect(db.seller_payout_methods.updateMany).not.toHaveBeenCalled();
  expect(auditAdminAction).not.toHaveBeenCalled();
});

it("refuses a destination that was removed, because there is no hold on it to clear", async () => {
  db.seller_payout_methods.findUnique.mockResolvedValue({
    id: METHOD,
    shopId: "shop-1",
    type: "vodafone",
    payableAfter: new Date(Date.now() + HOUR),
    archivedAt: new Date(),
  });

  const res = await release();

  expect(res.status).toHaveBeenCalledWith(409);
  expect(db.seller_payout_methods.updateMany).not.toHaveBeenCalled();
  expect(auditAdminAction).not.toHaveBeenCalled();
});

it("refuses a destination that is not there, and an id that is not one", async () => {
  db.seller_payout_methods.findUnique.mockResolvedValue(null);
  expect((await release()).status).toHaveBeenCalledWith(404);

  const bad = makeRes();
  await releasePayoutDestinationHold(
    { params: { methodId: "wallet-1" } } as any,
    bad,
    jest.fn(),
  );
  expect(bad.status).toHaveBeenCalledWith(400);
  expect(db.seller_payout_methods.updateMany).not.toHaveBeenCalled();
});

it("does not release a hold that was written after it read the row", async () => {
  // The race: an operator releases a hold, and between this handler's read and its write the row
  // gains a new one - a re-verification, a second identifier, an archive and re-add. Without the
  // condition on the date, the update lands by id and clears a hold nobody looked at, and the trail
  // records the older date as `from` - a record that says an operator opened a hold that was not the
  // one they opened.
  const read = new Date(Date.now() + 18 * HOUR);
  const rewritten = new Date(Date.now() + 30 * 24 * HOUR);
  db.seller_payout_methods.findUnique
    .mockResolvedValueOnce({
      id: METHOD,
      shopId: "shop-1",
      type: "vodafone",
      payableAfter: read,
      archivedAt: null,
    })
    .mockResolvedValueOnce({ payableAfter: rewritten, archivedAt: null });
  db.seller_payout_methods.updateMany.mockResolvedValue({ count: 0 });

  const res = await release();

  expect(db.seller_payout_methods.updateMany).toHaveBeenCalledWith({
    where: { id: METHOD, payableAfter: read },
    data: { payableAfter: expect.any(Date) },
  });
  expect(res.status).toHaveBeenCalledWith(409);
  expect(res.json.mock.calls[0][0]).toMatchObject({ success: false });
  expect(String(res.json.mock.calls[0][0].message)).toContain("nothing was recorded");
  expect(auditAdminAction).not.toHaveBeenCalled();
});

it("answers already-open when the row became open under it rather than writing again", async () => {
  // The other way the swap loses: the row opened between the read and the write - a seller's own
  // destination passed its date, or another operator released it. There is nothing to do, and the
  // answer says so without a second write and without a row in the trail.
  const read = new Date(Date.now() + 18 * HOUR);
  db.seller_payout_methods.findUnique
    .mockResolvedValueOnce({
      id: METHOD,
      shopId: "shop-1",
      type: "vodafone",
      payableAfter: read,
      archivedAt: null,
    })
    .mockResolvedValueOnce({ payableAfter: new Date(Date.now() - HOUR), archivedAt: null });
  db.seller_payout_methods.updateMany.mockResolvedValue({ count: 0 });

  const res = await release();

  expect(res.status).toHaveBeenCalledWith(200);
  expect(res.json.mock.calls[0][0]).toMatchObject({ success: true, released: false });
  expect(db.seller_payout_methods.updateMany).toHaveBeenCalledTimes(1);
  expect(auditAdminAction).not.toHaveBeenCalled();
});

it("files the trail under the seller, so a search for that seller finds it", async () => {
  // The row the release leaves behind exists to answer "who opened this, and for whom". Both halves
  // are ids, and they are two different columns: filing the shop id under targetType "seller" makes
  // the record invisible to the filter that would look for it.
  const held = new Date(Date.now() + 18 * HOUR);
  db.seller_payout_methods.findUnique.mockResolvedValue({
    id: METHOD,
    shopId: "0123456789abcdef0123c0de",
    sellerId: "0123456789abcdef0123c0ff",
    type: "vodafone",
    payableAfter: held,
    archivedAt: null,
  });

  const res = await release();
  expect(res.status).toHaveBeenCalledWith(200);

  const [, , target] = (auditAdminAction as jest.Mock).mock.calls[0];
  expect(target).toEqual({ type: "seller", id: "0123456789abcdef0123c0ff", label: `destination ${METHOD}` });
  // And the select asked for it, rather than reading a column that happened to be there.
  expect(db.seller_payout_methods.findUnique).toHaveBeenCalledWith(
    expect.objectContaining({ select: expect.objectContaining({ sellerId: true }) }),
  );
});
