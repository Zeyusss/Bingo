// Both admin lists split their rows into deleted and not-deleted with a bare
// `{ isDeleted: false }` on a required column. They now share the one clause in
// packages/libs/mongo/unset.ts, so the two lists cannot drift from the rest of
// the codebase again.
//
// What this does not do, and what these tests therefore do not claim: it does
// not make a row written before the column existed visible. Measured on this
// Prisma client, `{ isDeleted: { not: true } }` compiles to an equality-style
// test that matched only the row carrying false, where Mongo's `$ne` matched
// the absent row too. Those rows need a one-time backfill; it has not run.
jest.mock("@packages/libs/prisma", () => ({
  __esModule: true,
  default: {
    sellers: { findMany: jest.fn(), count: jest.fn() },
    users: { findMany: jest.fn(), count: jest.fn() },
  },
}));
jest.mock("../../apps/admin-service/src/utils/name-email", () => ({
  checkNameEmail: jest.fn(),
}));
jest.mock("../../apps/admin-service/src/utils/admin-audit", () => ({
  auditAdminAction: jest.fn(),
}));
jest.mock(
  "../../apps/admin-service/src/controllers/admin/seller-retirement",
  () => ({ retireSeller: jest.fn() }),
);

import prisma from "@packages/libs/prisma";
import { notDeletedRequired } from "../../packages/libs/mongo/unset";
import { getAllSellers } from "../../apps/admin-service/src/controllers/admin/sellers";
import { getAllUsers } from "../../apps/admin-service/src/controllers/admin/users";

const db = prisma as any;

const makeRes = () => {
  const res: any = {};
  res.status = jest.fn().mockReturnValue(res);
  res.json = jest.fn().mockReturnValue(res);
  return res;
};

beforeEach(() => {
  jest.clearAllMocks();
  db.sellers.findMany.mockResolvedValue([]);
  db.sellers.count.mockResolvedValue(0);
  db.users.findMany.mockResolvedValue([]);
  db.users.count.mockResolvedValue(0);
});

describe("getAllSellers", () => {
  it("asks for live sellers with the shared clause, for the page and the count", async () => {
    await getAllSellers({ query: {} } as any, makeRes(), jest.fn());

    expect(db.sellers.findMany.mock.calls[0][0].where).toEqual(
      notDeletedRequired,
    );
    expect(db.sellers.count.mock.calls[0][0].where).toEqual(notDeletedRequired);
  });

  it("keeps the deleted branch an equality on true", async () => {
    await getAllSellers(
      { query: { showDeleted: "true" } } as any,
      makeRes(),
      jest.fn(),
    );

    expect(db.sellers.findMany.mock.calls[0][0].where).toEqual({
      isDeleted: true,
    });
  });
});

describe("getAllUsers", () => {
  it("asks for live users with the shared clause, for the page and the count", async () => {
    await getAllUsers({ query: {} } as any, makeRes(), jest.fn());

    expect(db.users.findMany.mock.calls[0][0].where).toEqual(notDeletedRequired);
    expect(db.users.count.mock.calls[0][0].where).toEqual(notDeletedRequired);
  });

  it("keeps the deleted branch an equality on true", async () => {
    await getAllUsers(
      { query: { showDeleted: "true" } } as any,
      makeRes(),
      jest.fn(),
    );

    expect(db.users.findMany.mock.calls[0][0].where).toEqual({
      isDeleted: true,
    });
  });
});
