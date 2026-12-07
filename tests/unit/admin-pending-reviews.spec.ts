// Row 424. "Pending Reviews" on the admin verification page was the total of a
// list that held two states (Pending and RequiresResubmission) and sellers who
// no longer exist: a deleted seller, and a blocked one whose approval the
// service refuses outright (reviewVerification: "this seller is blocked").
// Neither belongs in the queue an admin works from, so the list and its count
// now leave them out, and the response says how the total splits, so the page
// can name the two states instead of calling both "Pending".
//
// The fake database applies the where clauses the code sends to plain rows.
jest.mock("@packages/libs/imagekit", () => ({
  imagekit: { upload: jest.fn(), deleteFile: jest.fn(), url: jest.fn() },
}));
jest.mock("@packages/libs/prisma", () => ({
  __esModule: true,
  default: { sellers: { findMany: jest.fn(), count: jest.fn() } },
}));

import prisma from "@packages/libs/prisma";
import { getPendingVerifications } from "../../apps/admin-service/src/controllers/admin/verifications";

const db = prisma as any;

const matches = (row: any, where: any = {}): boolean =>
  Object.entries(where).every(([key, cond]: [string, any]) => {
    if (key === "OR") return cond.some((c: any) => matches(row, c));
    if (key === "AND") return cond.every((c: any) => matches(row, c));
    const v = row[key];
    if (cond !== null && typeof cond === "object") {
      if ("not" in cond) return v !== undefined && v !== cond.not;
      if ("isSet" in cond) return (v !== undefined) === cond.isSet;
    }
    return v === cond;
  });

const base = { isBlocked: false, isDeleted: false };
const SELLERS = [
  { id: "a", verificationStatus: "Pending", ...base },
  { id: "b", verificationStatus: "Pending", ...base },
  { id: "c", verificationStatus: "RequiresResubmission", ...base },
  { id: "d", verificationStatus: "Pending", ...base, isDeleted: true },
  { id: "e", verificationStatus: "RequiresResubmission", ...base, isBlocked: true },
  { id: "f", verificationStatus: "Pending", ...base, isBlocked: true },
  { id: "g", verificationStatus: "Approved", ...base },
  { id: "h", verificationStatus: "None", ...base },
];

const makeRes = () => {
  const res: any = {};
  res.status = jest.fn().mockReturnValue(res);
  res.json = jest.fn().mockReturnValue(res);
  return res;
};

const call = async () => {
  const res = makeRes();
  await getPendingVerifications({ query: {} } as any, res, jest.fn());
  return res.json.mock.calls[0][0];
};

beforeEach(() => {
  jest.clearAllMocks();
  db.sellers.findMany.mockImplementation(async ({ where }: any) =>
    SELLERS.filter((r) => matches(r, where)),
  );
  db.sellers.count.mockImplementation(async (args: any = {}) =>
    SELLERS.filter((r) => matches(r, args.where)).length,
  );
});

describe("admin verification queue", () => {
  it("counts three sellers, not six: deleted and blocked sellers are not in the queue", async () => {
    const body = await call();
    expect(body.pagination.totalCount).toBe(3);
  });

  it("lists the same sellers it counts", async () => {
    const body = await call();
    expect(body.verifications.map((s: any) => s.id).sort()).toEqual(["a", "b", "c"]);
    expect(body.pagination.totalCount).toBe(body.verifications.length);
  });

  it("says how the total splits between the two states", async () => {
    const body = await call();
    expect(body.counts).toEqual({ pending: 2, requiresResubmission: 1 });
    expect(body.counts.pending + body.counts.requiresResubmission).toBe(
      body.pagination.totalCount,
    );
  });
});
