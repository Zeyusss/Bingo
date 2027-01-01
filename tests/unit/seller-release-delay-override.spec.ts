// One seller's own release hold: `sellers.releaseDelayDays`, the column that existed in the schema and
// which nothing in the tree wrote.
//
// It is the override the ladder has no rung for, and the reason it is a WAIT rather than a switch is
// the whole point of the cut it belongs to: the door is the withdrawals switch and the ceiling is the
// cap, so this decides when one shop's money becomes available and never whether money may leave.
//
// Clearing it is a decision too. Zero means "no wait after the sale, still never before the delivery
// floor"; null means "put this shop back on the ladder". A route that read them the same way would
// leave a seller on a hold nobody chose.
jest.mock("@packages/libs/prisma", () => ({
  __esModule: true,
  default: {
    sellers: { findUnique: jest.fn(), update: jest.fn() },
  },
}));
jest.mock("../../apps/admin-service/src/utils/admin-audit", () => ({
  auditAdminAction: jest.fn(async () => undefined),
}));

import prisma from "@packages/libs/prisma";
import { auditAdminAction } from "../../apps/admin-service/src/utils/admin-audit";
import { updateSellerReleaseDelay } from "../../apps/admin-service/src/controllers/admin/seller-release-delay";
import { TRUST_LADDER_BOUNDS } from "@packages/utils/trust-ladder";

const db = prisma as any;
const SELLER_ID = "0123456789abcdef01234567";

beforeEach(() => {
  jest.clearAllMocks();
  db.sellers.findUnique.mockReset();
  db.sellers.update.mockReset();
  db.sellers.findUnique.mockResolvedValue({
    id: SELLER_ID,
    email: "seller@example.com",
    releaseDelayDays: null,
  });
  db.sellers.update.mockImplementation(async ({ data }: any) => ({
    releaseDelayDays: data.releaseDelayDays,
  }));
});

const makeRes = () => {
  const res: any = {};
  res.status = jest.fn(() => res);
  res.json = jest.fn(() => res);
  return res;
};

const put = async (releaseDelayDays: unknown) => {
  const res = makeRes();
  await updateSellerReleaseDelay(
    { params: { sellerId: SELLER_ID }, body: { releaseDelayDays } } as any,
    res,
    jest.fn(),
  );
  return res;
};

describe("setting one seller's hold", () => {
  it("writes the number and records what it was and what it became", async () => {
    db.sellers.findUnique.mockResolvedValue({
      id: SELLER_ID,
      email: "seller@example.com",
      releaseDelayDays: 7,
    });

    const res = await put(30);

    expect(res.status).toHaveBeenCalledWith(200);
    expect(db.sellers.update).toHaveBeenCalledWith({
      where: { id: SELLER_ID },
      data: { releaseDelayDays: 30 },
      select: { releaseDelayDays: true },
    });
    const [, action, target, metadata] = (auditAdminAction as jest.Mock).mock.calls[0];
    expect(action).toBe("seller.release_delay");
    expect(target).toMatchObject({ type: "seller", id: SELLER_ID });
    expect(metadata).toEqual({ from: 7, to: 30 });
    expect(res.json.mock.calls[0][0]).toEqual({
      success: true,
      releaseDelayDays: 30,
      override: true,
    });
  });

  it("takes a form's string, because that is what a form posts", async () => {
    const res = await put("21");

    expect(res.status).toHaveBeenCalledWith(200);
    expect(res.json.mock.calls[0][0].releaseDelayDays).toBe(21);
  });

  it("takes zero as a decision, and says it is an override rather than the ladder", async () => {
    const res = await put(0);

    expect(res.json.mock.calls[0][0]).toEqual({
      success: true,
      releaseDelayDays: 0,
      override: true,
    });
  });

  it("clears the hold and puts the seller back on the ladder", async () => {
    // Null and an empty box are the same act: this shop has no hold of its own any more.
    for (const value of [null, ""]) {
      jest.clearAllMocks();
      const res = await put(value);
      expect(db.sellers.update).toHaveBeenCalledWith({
        where: { id: SELLER_ID },
        data: { releaseDelayDays: null },
        select: { releaseDelayDays: true },
      });
      expect(res.json.mock.calls[0][0]).toEqual({
        success: true,
        releaseDelayDays: null,
        override: false,
      });
    }
  });

  it("refuses a number outside the band, and writes nothing", async () => {
    for (const value of [-1, TRUST_LADDER_BOUNDS.overrideDelayDays.max + 1, 2.5, "soon"]) {
      jest.clearAllMocks();
      const res = await put(value);
      expect(res.status).toHaveBeenCalledWith(400);
      expect(db.sellers.update).not.toHaveBeenCalled();
      expect(auditAdminAction).not.toHaveBeenCalled();
    }
  });

  it("refuses an id that is not one, and a seller that is not there", async () => {
    const badId = makeRes();
    await updateSellerReleaseDelay(
      { params: { sellerId: "shop-1" }, body: { releaseDelayDays: 3 } } as any,
      badId,
      jest.fn(),
    );
    expect(badId.status).toHaveBeenCalledWith(400);

    db.sellers.findUnique.mockResolvedValue(null);
    const missing = await put(3);
    expect(missing.status).toHaveBeenCalledWith(404);
    expect(db.sellers.update).not.toHaveBeenCalled();
  });
});
