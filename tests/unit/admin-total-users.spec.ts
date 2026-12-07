// Row 417. The admin card "Total Users" was prisma.users.count() with no
// predicate, while the users list hides deleted accounts by default, so the card
// and the list it summarises disagreed by every deleted account the platform has
// ever had. The card now counts what the list's default view shows.
//
// A correction to the row's own description: it says the gap includes blocked
// accounts, but the list does NOT hide blocked users (it shows them, with an
// isBlocked column), so a blocked user is in the list's default total and stays
// in the card. The card matches the list; it does not invent a second rule.
//
// The fake database applies the where clauses the code sends to plain rows.
jest.mock("@packages/libs/prisma", () => ({
  __esModule: true,
  default: {
    users: { findMany: jest.fn(), count: jest.fn() },
    sellers: { findMany: jest.fn(), count: jest.fn() },
    shops: { findMany: jest.fn() },
    orders: { count: jest.fn() },
    $runCommandRaw: jest.fn(),
  },
}));
jest.mock("@packages/libs/kafka", () => ({ kafka: {}, kafkaEnabled: false }));
jest.mock("../../apps/admin-service/src/utils/name-email", () => ({
  checkNameEmail: jest.fn(),
}));
jest.mock("../../apps/admin-service/src/utils/admin-audit", () => ({
  auditAdminAction: jest.fn(),
}));

import prisma from "@packages/libs/prisma";
import { fetchSystemStats } from "../../apps/admin-service/src/utils/dashboardData";
import { getAllUsers } from "../../apps/admin-service/src/controllers/admin/users";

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

const USERS = [
  { id: "u1", isDeleted: false, isBlocked: false },
  { id: "u2", isDeleted: false, isBlocked: false },
  { id: "u3", isDeleted: false, isBlocked: true },
  { id: "u4", isDeleted: true, isBlocked: false },
  { id: "u5", isDeleted: true, isBlocked: true },
];

const makeRes = () => {
  const res: any = {};
  res.status = jest.fn().mockReturnValue(res);
  res.json = jest.fn().mockReturnValue(res);
  return res;
};

beforeEach(() => {
  jest.clearAllMocks();
  db.users.findMany.mockImplementation(async ({ where }: any) =>
    USERS.filter((r) => matches(r, where)),
  );
  db.users.count.mockImplementation(async (args: any = {}) =>
    USERS.filter((r) => matches(r, args.where)).length,
  );
  db.sellers.findMany.mockResolvedValue([]);
  db.orders.count.mockResolvedValue(0);
  db.$runCommandRaw.mockResolvedValue({ ok: 1 });
});

const cardTotal = async () => {
  jest.useFakeTimers();
  try {
    return (await fetchSystemStats()).totalUsers;
  } finally {
    jest.useRealTimers();
  }
};

describe("admin dashboard, Total Users", () => {
  it("does not count deleted accounts: three of five rows, not five", async () => {
    expect(await cardTotal()).toBe(3);
  });

  it("equals the users list's default total", async () => {
    const res = makeRes();
    await getAllUsers({ query: {} } as any, res, jest.fn());
    const listTotal = res.json.mock.calls[0][0].meta.totalUsers;

    expect(listTotal).toBe(3);
    expect(await cardTotal()).toBe(listTotal);
  });

  it("keeps a blocked account, because the list's default view shows it", async () => {
    const res = makeRes();
    await getAllUsers({ query: {} } as any, res, jest.fn());
    const ids = res.json.mock.calls[0][0].data.map((u: any) => u.id);

    expect(ids).toContain("u3");
    expect(await cardTotal()).toBe(ids.length);
  });
});
