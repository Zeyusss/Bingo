// address.isDefault had two definitions of "default address": the schema says
// true by default while the writer writes false unless the form asks, and the
// clearing write asked for `isDefault: true`, which cannot match a row whose
// field is absent. The connector fills the schema default on such a row, so it
// reads as the default while no filter can see it - after a new default is set,
// two rows read as default and the cart preselected whichever came first.
//
// These cases pin the write shapes: the clear is keyed on the user, never on the
// field. The schema default flip is held behind the backfill (one deliberate
// default per account) and is not in this change. The end-to-end case needs a
// database and is skipped below.
jest.mock("@packages/libs/prisma", () => ({
  __esModule: true,
  default: {
    // The two writes are one transaction in the handler; the mock runs the
    // callback against the same fakes so the assertions stay on the write shape.
    $transaction: jest.fn(async (arg: any) =>
      Array.isArray(arg) ? Promise.all(arg) : arg(prisma as any),
    ),
    address: {
      count: jest.fn(),
      create: jest.fn(),
      findFirst: jest.fn(),
      findMany: jest.fn(),
      update: jest.fn(),
      updateMany: jest.fn(),
    },
  },
}));

import prisma from "@packages/libs/prisma";
import {
  addUserAddress,
  editUserAddress,
  setDefaultUserAddress,
} from "../../apps/auth-service/src/controllers/auth/addresses";

const db = prisma as any;
const ADDRID = "6712ab000000000000000001";

const makeRes = () => {
  const res: any = {};
  res.status = jest.fn().mockReturnValue(res);
  res.json = jest.fn().mockReturnValue(res);
  return res;
};

const body = {
  label: "Home",
  name: "Zeyad",
  phone: "01068914750",
  street: "1 Nile St",
  city: "Bilbeis",
  state: "Sharqia",
  zip: "44621",
  country: "Egypt",
};

beforeEach(() => {
  jest.clearAllMocks();
  db.address.count.mockResolvedValue(1);
  db.address.findFirst.mockResolvedValue({ id: ADDRID, userId: "user-1" });
  db.address.updateMany.mockResolvedValue({ count: 2 });
  db.address.create.mockResolvedValue({ id: "addr-2" });
  db.address.update.mockResolvedValue({ id: ADDRID });
});

describe("the clear-the-previous-default write", () => {
  it("is keyed on the user, so a row with no value is cleared too (create)", async () => {
    await addUserAddress(
      { user: { id: "user-1" }, body: { ...body, isDefault: true } } as any,
      makeRes(),
      jest.fn(),
    );
    expect(db.address.updateMany).toHaveBeenCalledTimes(1);
    expect(db.address.updateMany.mock.calls[0][0]).toEqual({
      where: { userId: "user-1" },
      data: { isDefault: false },
    });
  });

  it("is keyed on the user when an edit sets the default", async () => {
    await editUserAddress(
      { user: { id: "user-1" }, body: { isDefault: true }, params: { addressId: ADDRID } } as any,
      makeRes(),
      jest.fn(),
    );
    expect(db.address.updateMany).toHaveBeenCalledTimes(1);
    expect(db.address.updateMany.mock.calls[0][0].where).toEqual({ userId: "user-1" });
  });

  it("is keyed on the user when a default is set explicitly", async () => {
    const next = jest.fn();
    await setDefaultUserAddress(
      { user: { id: "user-1" }, params: { addressId: ADDRID } } as any,
      makeRes(),
      next,
    );
    expect(db.address.updateMany.mock.calls[0][0]).toEqual({
      where: { userId: "user-1" },
      data: { isDefault: false },
    });
  });
});

describe("the first address", () => {
  it("is the default, because no other address exists to be one", async () => {
    db.address.count.mockResolvedValue(0);
    await addUserAddress(
      { user: { id: "user-1" }, body: { ...body } } as any,
      makeRes(),
      jest.fn(),
    );
    expect(db.address.create.mock.calls[0][0].data.isDefault).toBe(true);
  });

  it("does not clear anything, because there is nothing to clear", async () => {
    db.address.count.mockResolvedValue(0);
    await addUserAddress(
      { user: { id: "user-1" }, body: { ...body } } as any,
      makeRes(),
      jest.fn(),
    );
    expect(db.address.updateMany).not.toHaveBeenCalled();
  });
});

describe("the writer", () => {
  it("writes the field explicitly on create, so the column default is never the decision", async () => {
    await addUserAddress(
      { user: { id: "user-1" }, body: { ...body } } as any,
      makeRes(),
      jest.fn(),
    );
    expect(db.address.create.mock.calls[0][0].data.isDefault).toBe(false);
    expect(db.address.updateMany).not.toHaveBeenCalled();
  });
});

// Needs a live database, which no environment here has: the point of the case is
// that a row written before the column existed is treated the same way by the
// clear and the reader, and only a real Mongo document can carry that absence.
// Run this when DATABASE_URL is available; until then the row is not closed.
it.skip("leaves exactly one address reading as default when one row predates the column", async () => {
  // address A: written before the column, field absent
  // address B: created with isDefault true
  // then: exactly one address reads isDefault true, and the cart picks it
});
