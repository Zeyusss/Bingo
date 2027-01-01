// The seller's payout destination routes.
//
// C1 is checked from the write side: what reaches the database is a ciphertext, and the
// plaintext is nowhere in the row, the audit trail or the response. C2 is checked on the
// national ID, which must never appear as a last four. C5 is checked where it bites: an
// archive while a withdrawal is open is refused and nothing is written. C8 is checked from
// both ends: the admin read asks for no identifier, and no admin route can change a
// destination at all.
import { asTransactionHandle, transactionView } from "../helpers/interactive-transaction-fixture";

jest.mock("@packages/libs/prisma", () => ({
  __esModule: true,
  default: {
    shops: { findUnique: jest.fn(), findMany: jest.fn(async () => []) },
    sellers: { findMany: jest.fn(async () => []) },
    seller_payout_methods: {
      create: jest.fn(),
      findMany: jest.fn(),
      findFirst: jest.fn(),
      update: jest.fn(),
      updateMany: jest.fn(),
    },
    seller_payout_audit: { create: jest.fn() },
    // The admin queue asks how many requests wait on a retired rail, over the whole table.
    withdrawal_requests: { findMany: jest.fn(), count: jest.fn(async () => 0) },
    notifications: { create: jest.fn() },
    payout_default_guards: { create: jest.fn(), updateMany: jest.fn() },
    $transaction: jest.fn(),
  },
}));
jest.mock("../../apps/order-service/src/controllers/order/shared", () => ({
  __esModule: true,
  logger: { info: jest.fn(), warning: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

import fs from "fs";
import path from "path";
import prisma from "@packages/libs/prisma";
import { decryptIdentifier, identifierHashOf } from "@packages/libs/crypto/payout-field-crypto";
import {
  archivePayoutDestination,
  createPayoutDestination,
  listPayoutDestinations,
} from "../../apps/order-service/src/controllers/order/payout-destinations";
import { adminWithdrawalQueue } from "../../apps/order-service/src/controllers/order/withdrawals";
import { DESTINATION_COOLING_MINUTES } from "@packages/utils/seller-payout-destinations";
import { WALLET_CAP_MINOR } from "@packages/utils/seller-withdrawal";

const methods = prisma.seller_payout_methods as any;
const guards = (prisma as any).payout_default_guards;
const audits = prisma.seller_payout_audit as any;
const notifications = prisma.notifications as any;
const withdrawals = prisma.withdrawal_requests as any;

// The mock honours the where clause it is given. A mock that hands back its seeded rows
// whatever the query says makes a read-side test green under exactly the mutation it exists
// to catch: restore the old inline `in: ["pending", "approved"]` at the caller and a seeded
// `settling` row still comes back, so the refusal still happens and the test still passes.
// That blind spot has now cost this row twice, so the status clause is evaluated. Only
// `status` is modelled; every other key keeps the row, because the seeded rows are all this
// mock has and no case here turns on a shop or method filter.
const matchStatus = (clause: any, status: string): boolean => {
  if (typeof clause === "string") return clause === status;
  if (Array.isArray(clause)) return clause.includes(status);
  if (clause && typeof clause === "object") {
    if ("in" in clause) return (clause.in as string[]).includes(status);
    if ("notIn" in clause) return !(clause.notIn as string[]).includes(status);
    if ("equals" in clause) return clause.equals === status;
    if ("not" in clause) return !matchStatus(clause.not, status);
  }
  return true;
};
const matchesWhere = (where: any, row: any): boolean => {
  if (!where || typeof where !== "object") return true;
  return Object.entries(where).every(([key, value]) => {
    if (key === "AND") return (value as any[]).every((node) => matchesWhere(node, row));
    if (key === "OR") return (value as any[]).some((node) => matchesWhere(node, row));
    if (key === "NOT") return !matchesWhere(value, row);
    if (key === "status") return matchStatus(value, row.status);
    // The windows are real: a cap sum that keyed a paid payout on the day it was asked for
    // instead of the day it settled would pass a matcher that ignored these bounds.
    if (key === "methodIdentifierHash") return row.methodIdentifierHash === value;
    if (key === "requestedAt" || key === "settledAt") {
      const bound = value as { gte?: Date };
      const at = (row as any)[key];
      return bound?.gte ? at instanceof Date && at.getTime() >= bound.gte.getTime() : true;
    }
    return true;
  });
};
const seedWithdrawals = (rows: any[]) =>
  withdrawals.findMany.mockImplementation(async ({ where }: any) =>
    rows.filter((row) => matchesWhere(where, row)),
  );

const response = () => {
  const res: any = { statusCode: 0, body: null };
  res.status = (code: number) => {
    res.statusCode = code;
    return res;
  };
  res.json = (body: any) => {
    res.body = body;
    return res;
  };
  return res;
};

const req = (body: any = {}, params: any = {}) => ({
  seller: { id: "seller_1" },
  body,
  params,
});

const rowFor = (overrides: Record<string, any> = {}) => ({
  id: "pm_1",
  shopId: "shop_1",
  sellerId: "seller_1",
  type: "vodafone",
  holderName: "Zeyad Mohamed",
  label: "My Vodafone",
  identifierCiphertext: "sealed",
  identifierHash: "hash",
  identifierLast4: "5678",
  verifiedStatus: "unverified",
  payableAfter: new Date("2026-12-09T10:00:00Z"),
  isDefault: false,
  archivedAt: null,
  createdAt: new Date("2026-12-08T10:00:00Z"),
  ...overrides,
});

beforeAll(() => {
  // A key of the right shape, so the crypto module runs for real rather than being mocked:
  // the assertion that matters is about what the database receives.
  process.env.PAYOUT_FIELD_KEY = "a".repeat(64);
});

beforeEach(() => {
  jest.clearAllMocks();
  (prisma.shops.findUnique as jest.Mock).mockResolvedValue({ id: "shop_1" });
  methods.updateMany.mockResolvedValue({ count: 0 });
  // The destination write runs inside a transaction that bumps the shop's guard row first;
  // with this the transaction client is the same mocked prisma, so every case below sees the
  // calls it always did.
  (prisma as any).$transaction.mockImplementation(async (fn: any) => fn(transactionView(prisma)));
  guards.create.mockResolvedValue({ id: "g_1" });
  guards.updateMany.mockResolvedValue({ count: 1 });
  notifications.create.mockResolvedValue({ id: "n_1" });
  audits.create.mockResolvedValue({ id: "a_1" });
});

describe("saving a destination", () => {
  it("writes a ciphertext, a hash and a last four, and never the plaintext", async () => {
    methods.create.mockImplementation(({ data }: any) => ({ id: "pm_1", ...data }));

    const res = response();
    await createPayoutDestination(
      req({
        type: "vodafone",
        holderName: "Zeyad Mohamed",
        label: "My Vodafone",
        identifier: "01012345678",
      }),
      res,
      jest.fn(),
    );

    expect(res.statusCode).toBe(201);
    const data = methods.create.mock.calls[0][0].data;
    expect(data.identifierCiphertext).not.toContain("01012345678");
    expect(decryptIdentifier(data.identifierCiphertext)).toBe("01012345678");
    expect(data.identifierHash).toMatch(/^[0-9a-f]{64}$/);
    expect(data.identifierHash).not.toContain("01012345678");
    expect(data.identifierLast4).toBe("5678");

    // The cooling period starts now, for every type.
    const hours =
      (new Date(data.payableAfter).getTime() - Date.now()) / (60 * 60 * 1000);
    expect(hours).toBeGreaterThan(DESTINATION_COOLING_MINUTES / 60 - 0.1);
    expect(hours).toBeLessThanOrEqual(DESTINATION_COOLING_MINUTES / 60);

    // The response carries the mask, not the value.
    expect(res.body.destination.masked).toBe("•••• 5678");
    expect(JSON.stringify(res.body)).not.toContain("01012345678");
    expect(JSON.stringify(res.body)).not.toContain(data.identifierCiphertext);
  });

  it("refuses a label that is blank after trimming, before anything is written", async () => {
    // `label` is a plain `String` in prisma/schema.prisma, so a row with no name is a row the
    // database is happy with - and on the page where a seller chooses where their money goes, that
    // row is a destination with nothing to recognise it by. The rule is the helper's: the export at
    // packages/utils/seller-payout-destinations.ts:664 is `destinationRefusal`, which answers
    // "Give this destination a name you will recognise." for a label that is blank after trimming,
    // and its own spec pins that sentence. What this case pins is the other half - that the route
    // asks it, at apps/order-service/src/controllers/order/payout-destinations.ts:125, before it
    // writes. No case on the writer can see that: the write itself stores the blank without
    // complaint, because `label: String(body.label).trim()` is a coercion and not a check.
    for (const blank of ["", "   ", "\t\n "]) {
      const res = response();
      await createPayoutDestination(
        req({
          type: "vodafone",
          holderName: "Zeyad Mohamed",
          label: blank,
          identifier: "01012345678",
        }),
        res,
        jest.fn(),
      );

      expect(res.statusCode).toBe(400);
      // By equality rather than containment: a containment assertion passes on a string that
      // carries both the right sentence and the wrong one.
      expect(res.body.message).toBe("Give this destination a name you will recognise.");
      // And nothing reached the database, neither the row nor its audit entry: the refusal is a
      // decision about the request, not a validation the write performs on its way in.
      expect(methods.create).not.toHaveBeenCalled();
      expect(audits.create).not.toHaveBeenCalled();
    }
  });

  it("records the change in the audit trail by name and by mask", async () => {
    methods.create.mockImplementation(({ data }: any) => ({ id: "pm_1", ...data }));
    await createPayoutDestination(
      req({
        type: "vodafone",
        holderName: "Zeyad Mohamed",
        label: "My Vodafone",
        identifier: "01012345678",
      }),
      response(),
      jest.fn(),
    );
    const audit = audits.create.mock.calls[0][0].data;
    expect(audit).toMatchObject({
      action: "added",
      actorRole: "seller",
      methodId: "pm_1",
      type: "vodafone",
      afterMasked: "•••• 5678",
      beforeMasked: null,
    });
    expect(audit.changedFields).toEqual(["holderName", "identifier", "label", "type"]);
    expect(JSON.stringify(audit)).not.toContain("01012345678");
  });

  it("tells the seller on their own notifications when a destination is added", async () => {
    methods.create.mockImplementation(({ data }: any) => ({ id: "pm_1", ...data }));
    await createPayoutDestination(
      req({
        type: "vodafone",
        holderName: "Zeyad Mohamed",
        label: "My Vodafone",
        identifier: "01012345678",
      }),
      response(),
      jest.fn(),
    );
    const notice = notifications.create.mock.calls[0][0].data;
    expect(notice.receiverId).toBe("seller_1");
    expect(notice.creatorId).toBe("seller_1");
    expect(notice.message).toContain("•••• 5678");
    // The unit follows the setting: the hold is a number of calendar days now, so a notice that
    // said hours would describe a rule the platform is not following.
    expect(notice.message).toContain("5 days");
    expect(JSON.stringify(notice)).not.toContain("01012345678");
  });

  it("takes the shop's guard row first, and does every write inside one transaction", async () => {
    // Measured at 045c457a: a transaction around the clear and the insert did NOT stop two
    // concurrent creates from both ending up default, because the two transactions share no
    // document - each clears a filter that matches nothing on a shop with no default yet, and
    // each inserts its own row - and Mongo aborts only on a write conflict. The guard row is
    // the document they share: both bump it, so one is aborted and retried.
    //
    // The concurrent pair itself is not expressible in this harness, and this case does not
    // pretend to: prisma is mocked, so a transaction here always succeeds. It pins the shape
    // that makes the exclusion possible - the guard is taken, its bump happens inside the
    // transaction, and neither the clear nor the insert goes around it.
    const tx = {
      payout_default_guards: { updateMany: jest.fn(async () => ({ count: 1 })) },
      seller_payout_methods: {
        updateMany: jest.fn(async () => ({ count: 1 })),
        create: jest.fn(async ({ data }: any) => ({ id: "pm_2", ...data })),
      },
    };
    let handed: any = null;
    (prisma as any).$transaction.mockImplementation(async (fn: any) => {
      handed = tx;
      return fn(asTransactionHandle(tx));
    });

    const res = response();
    await createPayoutDestination(
      req({
        type: "vodafone",
        holderName: "Zeyad Mohamed",
        label: "Main",
        identifier: "01012345678",
        isDefault: true,
      }),
      res,
      jest.fn(),
    );

    expect(res.statusCode).toBe(201);
    expect(guards.create).toHaveBeenCalledWith({ data: { shopId: "shop_1", serial: 0 } });
    expect(handed).toBe(tx);
    expect(tx.payout_default_guards.updateMany).toHaveBeenCalledWith({
      where: { shopId: "shop_1" },
      data: { serial: { increment: 1 } },
    });
    expect(tx.seller_payout_methods.updateMany).toHaveBeenCalledWith({
      where: { shopId: "shop_1", isDefault: true },
      data: { isDefault: false },
    });
    expect(tx.seller_payout_methods.create).toHaveBeenCalled();
    // Neither write went around the transaction.
    expect(methods.create).not.toHaveBeenCalled();
    expect(methods.updateMany).not.toHaveBeenCalled();
  });

  it("retries a write conflict and still answers 201", async () => {
    // The loser of a concurrent pair is aborted by Mongo, not refused by us: it has to come
    // back with a clean answer instead of a 500 on a double-click.
    (prisma as any).$transaction
      .mockRejectedValueOnce(
        Object.assign(new Error("Transaction failed due to a write conflict or a deadlock"), {
          code: "P2034",
        }),
      )
      .mockImplementation(async (fn: any) => fn(prisma));

    const res = response();
    await createPayoutDestination(
      req({ type: "vodafone", holderName: "Zeyad Mohamed", label: "Main", identifier: "01012345678" }),
      res,
      jest.fn(),
    );

    expect(res.statusCode).toBe(201);
    expect((prisma as any).$transaction).toHaveBeenCalledTimes(2);
  });

  it("treats an existing guard row as the row already there, not as an error", async () => {
    // The cold-shop case: a shop's first default has no guard row, so two contenders both try
    // to create one. The create happens outside the transaction, where the duplicate is the
    // row already existing - the same shape withdrawal-commit's ensureHold has - so the second
    // request goes on to the transaction instead of failing the request.
    guards.create.mockRejectedValue(
      Object.assign(new Error("Unique constraint failed on the fields: (`shopId`)"), {
        code: "P2002",
      }),
    );

    const res = response();
    await createPayoutDestination(
      req({ type: "vodafone", holderName: "Zeyad Mohamed", label: "Main", identifier: "01012345678" }),
      res,
      jest.fn(),
    );

    expect(res.statusCode).toBe(201);
    expect(guards.create).toHaveBeenCalled();
    expect(methods.create).toHaveBeenCalled();
  });

  it("retries when the guard row is not visible in this snapshot, rather than writing without it", async () => {
    // The other half of the cold-shop race: the winner's guard row was committed after this
    // request's snapshot, so the bump matches nothing. Writing anyway would be writing without
    // the serialization point, so the attempt is thrown away and the next one sees the row.
    let calls = 0;
    (prisma as any).$transaction.mockImplementation(async (fn: any) => {
      calls += 1;
      if (calls === 1) {
        const blind = {
          payout_default_guards: { updateMany: jest.fn(async () => ({ count: 0 })) },
          seller_payout_methods: {
            updateMany: jest.fn(async () => ({ count: 0 })),
            create: jest.fn(async () => {
              throw new Error("written without the guard row");
            }),
          },
        };
        return fn(asTransactionHandle(blind));
      }
      return fn(transactionView(prisma));
    });

    const res = response();
    await createPayoutDestination(
      req({ type: "vodafone", holderName: "Zeyad Mohamed", label: "Main", identifier: "01012345678" }),
      res,
      jest.fn(),
    );

    expect(res.statusCode).toBe(201);
    expect((prisma as any).$transaction).toHaveBeenCalledTimes(2);
    // Only the attempt that had the guard row wrote anything.
    expect(methods.create).toHaveBeenCalledTimes(1);
  });

  it("answers 409, not 500, when every attempt loses the guard row", async () => {
    (prisma as any).$transaction.mockRejectedValue(
      Object.assign(new Error("write conflict"), { code: "P2034" }),
    );

    const res = response();
    await createPayoutDestination(
      req({ type: "vodafone", holderName: "Zeyad Mohamed", label: "Main", identifier: "01012345678" }),
      res,
      jest.fn(),
    );

    expect(res.statusCode).toBe(409);
    expect(res.body.message).toContain(
      "Another change to your payout destinations is being saved right now.",
    );
    expect(methods.create).not.toHaveBeenCalled();
  });

  it("masks a national ID whole, in the audit trail and the response", async () => {
    methods.create.mockImplementation(({ data }: any) => ({ id: "pm_2", ...data }));
    const res = response();
    await createPayoutDestination(
      req({
        type: "post",
        holderName: "Zeyad Mohamed",
        label: "Post office",
        identifier: "29810011234567",
      }),
      res,
      jest.fn(),
    );
    expect(res.statusCode).toBe(201);
    expect(res.body.destination.masked).toBe("••••••••••••");
    expect(audits.create.mock.calls[0][0].data.afterMasked).toBe("••••••••••••");
    expect(notifications.create.mock.calls[0][0].data.message).toContain("••••••••••••");
    // The row keeps no last four for this type either.
    expect(methods.create.mock.calls[0][0].data.identifierLast4).toBe("4567");
    expect(JSON.stringify(res.body)).not.toContain("29810011234567");
  });

  it("refuses a destination nobody could pay, and writes nothing", async () => {
    const res = response();
    await createPayoutDestination(
      req({
        type: "vodafone",
        holderName: "Zeyad Mohamed",
        label: "My Vodafone",
        identifier: "1012345678",
      }),
      res,
      jest.fn(),
    );
    expect(res.statusCode).toBe(400);
    expect(res.body.message).toMatch(/11 digits starting with 0/);
    expect(methods.create).not.toHaveBeenCalled();
    expect(audits.create).not.toHaveBeenCalled();
  });

  it("saves a rail that cannot be paid yet, and says so in the capability", async () => {
    methods.create.mockImplementation(({ data }: any) => ({ id: "pm_3", ...data }));
    const res = response();
    await createPayoutDestination(
      req({
        type: "paypal",
        holderName: "Zeyad Mohamed",
        label: "PayPal",
        identifier: "seller@example.test",
      }),
      res,
      jest.fn(),
    );
    expect(res.statusCode).toBe(201);
    expect(res.body.destination.capability.state).toBe("needs_account");
    expect(res.body.destination.capability.reason).toMatch(/Egypt is not one of them/);
  });
});

describe("reading destinations", () => {
  // The one case that freezes the clock gives it back here, so every case after it reads the real
  // one: a frozen clock left in place makes the cases below it pass for the wrong reason.
  afterEach(() => jest.useRealTimers());

  it("returns the mask and the rail table, and nothing that opens a value", async () => {
    methods.findMany.mockResolvedValue([
      rowFor(),
      rowFor({ id: "pm_2", type: "post", identifierLast4: "4567", archivedAt: null }),
      rowFor({ id: "pm_old", archivedAt: new Date("2026-12-01T00:00:00Z") }),
    ]);
    // What this recipient has already taken: 50.00 pending and 30.00 approved, 80.00 against
    // the caps. The rows are the recipient's, not the shop's - the caps are the number's, and a
    // seller reading a ceiling needs the room the request route will refuse on, not this shop's
    // share of it.
    seedWithdrawals([
      { amountMinor: 5_000, status: "pending", methodIdentifierHash: "hash", requestedAt: new Date() },
      { amountMinor: 3_000, status: "approved", methodIdentifierHash: "hash", requestedAt: new Date() },
    ]);
    const res = response();
    await listPayoutDestinations(req(), res, jest.fn());

    expect(res.statusCode).toBe(200);
    // The remainder travels, not the sum: 60,000.00 less 80.00 today, 200,000.00 less 80.00 this
    // month. The committed figure is cross-shop - how much every seller has sent to this number -
    // and the screen needs the ceiling, not a statement about other people's payouts.
    expect(res.body.destinations[0].remainingTodayMinor).toBe(5_992_000);
    expect(res.body.destinations[0].remainingThisMonthMinor).toBe(19_992_000);
    expect(JSON.stringify(res.body)).not.toContain("sentTodayMinor");
    expect(JSON.stringify(res.body)).not.toContain("sentThisMonthMinor");
    // Keyed by the identifier hash and a window start on each arm, which is what makes the sum
    // the recipient's rather than one shop's: a mock that ignored the where would pass under a
    // shopId filter and the screen would offer an amount the route refuses. Two arms because a
    // paid payout counts on the day it settled and an open one on the day it was asked for.
    expect(withdrawals.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          methodIdentifierHash: "hash",
          OR: [
            { status: { in: ["pending", "approved"] }, requestedAt: { gte: expect.any(Date) } },
            { status: { in: ["paid"] }, settledAt: { gte: expect.any(Date) } },
          ],
        }),
      }),
    );
    // The archived row is not in the list.
    expect(res.body.destinations.map((d: any) => d.id)).toEqual(["pm_1", "pm_2"]);
    expect(res.body.destinations[0].masked).toBe("•••• 5678");
    expect(res.body.destinations[1].masked).toBe("••••••••••••");
    const body = JSON.stringify(res.body);
    expect(body).not.toContain("sealed");
    expect(body).not.toContain("hash");
    expect(body).not.toContain("identifierCiphertext");
    expect(body).not.toContain("identifierHash");
    // Every rail the marketplace offers is listed with its state, so the screen can explain what
    // is missing. Fifteen types exist and fourteen are offered: stripe_connect is retired, so it
    // is out of the offer list, and a stored row of that type still answers through the capability
    // (row 1212).
    expect(res.body.rails).toHaveLength(14);
    expect(res.body.rails.find((r: any) => r.type === "paypal").state).toBe("needs_account");
  });

  it("counts a payout that already settled today against the remainder", async () => {
    // The blocking defect one status narrower than the one this check closed: paying a 60,000
    // payout mid-day took it out of the sum, the remainder went back to a full day, the screen
    // offered it, the route accepted it and the rail refused it at send. A settled payout is
    // money the rail has already counted today, so it stays spent.
    // The month this case measures is the marketplace's, `Africa/Cairo` (day-window.ts:28), and
    // the route reads the process clock for it (withdrawal-caps.ts:118). Seeding from
    // `Date.now()` therefore made the case depend on when it ran: for the hours between Cairo's
    // midnight and UTC's, the row settled "two days ago" falls outside the
    // month sum and the remainder reads one million high. Frozen here to a mid-month Cairo
    // instant, so the case measures the month rule rather than the calendar.
    jest.useFakeTimers({ now: new Date("2026-06-15T09:00:00Z"), doNotFake: ["nextTick", "setImmediate", "setTimeout", "setInterval", "queueMicrotask"] });
    methods.findMany.mockResolvedValue([rowFor()]);
    const dayAgo = (days: number) => new Date(Date.now() - days * 24 * 60 * 60 * 1000);
    seedWithdrawals([
      // Asked for three days ago, settled an hour ago: today's room is gone, because the rail
      // counted the money the day it moved.
      { amountMinor: 4_000_000, status: "paid", methodIdentifierHash: "hash", requestedAt: dayAgo(3), settledAt: new Date() },
      // Settled two days ago, so it took that day's room and still counts against the month.
      { amountMinor: 1_000_000, status: "paid", methodIdentifierHash: "hash", requestedAt: dayAgo(2), settledAt: dayAgo(2) },
      // Settled last month in Cairo, so it took that month's room and must not count here.
      { amountMinor: 7_000_000, status: "paid", methodIdentifierHash: "hash", requestedAt: new Date("2026-05-20T09:00:00Z"), settledAt: new Date("2026-05-20T09:00:00Z") },
    ]);
    const res = response();
    await listPayoutDestinations(req(), res, jest.fn());

    expect(res.statusCode).toBe(200);
    // 40,000.00 spent today, so 20,000.00 of today's 60,000.00 is left - and the row settled two
    // days ago is not in that figure, which is what keeps a paid payout on the day it moved.
    // Both are in the month: 200,000.00 less 50,000.00.
    expect(res.body.destinations[0].remainingTodayMinor).toBe(2_000_000);
    expect(res.body.destinations[0].remainingThisMonthMinor).toBe(15_000_000);
  });

  it("sends no remainder for a rail that has no caps", async () => {
    // A bank transfer is not capped by the wallet rails' limits, so a figure here would be a
    // limit that does not exist.
    methods.findMany.mockResolvedValue([rowFor({ id: "pm_bank", type: "bank_card" })]);
    seedWithdrawals([{ amountMinor: 5_000, status: "pending", methodIdentifierHash: "hash", requestedAt: new Date() }]);
    const res = response();
    await listPayoutDestinations(req(), res, jest.fn());

    expect(res.statusCode).toBe(200);
    expect(res.body.destinations[0].remainingTodayMinor).toBeNull();
    expect(res.body.destinations[0].remainingThisMonthMinor).toBeNull();
  });

  it("says the shop has an archived destination, and sends nothing about the row itself", async () => {
    // The picker's empty state is ambiguous without this: a seller who archived the one they had
    // and a seller who never saved one both arrive with an empty list and read the same sentence.
    // The fact travels as a boolean; the archived row's id, mask and hash stay here.
    methods.findMany.mockResolvedValue([
      rowFor({ id: "pm_live", identifierLast4: "1111", archivedAt: null }),
      rowFor({ id: "pm_gone", identifierLast4: "9999", archivedAt: new Date() }),
    ]);
    const res = response();
    await listPayoutDestinations(req(), res, jest.fn());

    expect(res.statusCode).toBe(200);
    expect(res.body.destinations).toHaveLength(1);
    expect(res.body.hasArchivedDestinations).toBe(true);
    expect(JSON.stringify(res.body)).not.toContain("pm_gone");
    expect(JSON.stringify(res.body)).not.toContain("9999");
  });

  it("says no when the shop has archived nothing", async () => {
    methods.findMany.mockResolvedValue([rowFor({ archivedAt: null })]);
    const res = response();
    await listPayoutDestinations(req(), res, jest.fn());

    expect(res.statusCode).toBe(200);
    expect(res.body.hasArchivedDestinations).toBe(false);
  });
});

describe("one wallet, one key", () => {
  const save = async (identifier: string) => {
    methods.create.mockImplementation(({ data }: any) => ({ id: "pm_1", ...data }));
    const res = response();
    await createPayoutDestination(
      req({ type: "vodafone", holderName: "Zeyad Mohamed", label: "My Vodafone", identifier }),
      res,
      jest.fn(),
    );
    expect(res.statusCode).toBe(201);
    return methods.create.mock.calls.at(-1)[0].data;
  };

  it("stores one value and one hash for one wallet, however it was typed", async () => {
    // The hash used to be the HMAC of the trimmed string, so a number typed with the spaces a
    // person reads off a card was a second key for the same wallet. The caps are keyed by that
    // hash, so the rail's daily ceiling became two ceilings for one number.
    const plain = await save("01012345678");
    const spaced = await save("010 1234 5678");

    expect(spaced.identifierHash).toBe(plain.identifierHash);
    expect(spaced.identifierHash).toBe(identifierHashOf("01012345678"));
    // The stored value is canonical too, so the row, the mask and the hash describe one number
    // and an operator reading the row cannot send to a differently typed one.
    expect(decryptIdentifier(spaced.identifierCiphertext)).toBe("01012345678");
    expect(spaced.identifierLast4).toBe("5678");
    // A different wallet is still a different key.
    expect((await save("01012345679")).identifierHash).not.toBe(plain.identifierHash);
  });

  it("makes the second format meet the ceiling the first one spent", async () => {
    const first = await save("01012345678");
    const second = await save("010 1234 5678");
    expect(second.identifierHash).toBe(first.identifierHash);

    // A payout that settled today against the first destination, on the key the first one
    // stored. The mock matches this row on that hash, so a second key would not see it and the
    // remainder would come back whole - which is what the case is for.
    const dayAgo = (days: number) => new Date(Date.now() - days * 24 * 60 * 60 * 1000);
    seedWithdrawals([
      {
        amountMinor: WALLET_CAP_MINOR.perDay,
        status: "paid",
        methodIdentifierHash: first.identifierHash,
        requestedAt: dayAgo(1),
        settledAt: new Date(),
      },
    ]);
    methods.findMany.mockResolvedValue([rowFor({ identifierHash: second.identifierHash })]);

    const res = response();
    await listPayoutDestinations(req(), res, jest.fn());

    expect(res.statusCode).toBe(200);
    expect(res.body.destinations[0].remainingTodayMinor).toBe(0);
  });
});

describe("removing a destination", () => {
  it("is refused while a withdrawal on it is pending, and writes nothing", async () => {
    methods.findFirst.mockResolvedValue(rowFor());
    seedWithdrawals([{ id: "wd_777", status: "pending" }]);

    const res = response();
    await archivePayoutDestination(req({}, { id: "pm_1" }), res, jest.fn());

    expect(res.statusCode).toBe(409);
    expect(res.body.message).toContain("One of your withdrawals from this destination has not finished");
    expect(methods.update).not.toHaveBeenCalled();
    expect(audits.create).not.toHaveBeenCalled();
  });

  it("is refused for an approved withdrawal that has not settled either", async () => {
    methods.findFirst.mockResolvedValue(rowFor());
    seedWithdrawals([{ id: "wd_888", status: "approved" }]);
    const res = response();
    await archivePayoutDestination(req({}, { id: "pm_1" }), res, jest.fn());
    expect(res.statusCode).toBe(409);
    expect(methods.update).not.toHaveBeenCalled();
  });

  // Row 1133. The read is part of the change: a withdrawal in a state nobody has classified
  // never reached the predicate while this query asked for `pending` or `approved` only, so
  // the widened freeze did nothing for exactly the rows it exists to protect. This test goes
  // through the route, not the predicate, because a predicate test cannot prove reachability.
  it("is refused for a withdrawal in a state nobody has classified", async () => {
    methods.findFirst.mockResolvedValue(rowFor());
    seedWithdrawals([{ id: "wd_999", status: "settling" }]);

    const res = response();
    await archivePayoutDestination(req({}, { id: "pm_1" }), res, jest.fn());

    expect(res.statusCode).toBe(409);
    // The id and the raw state used to be in this sentence. Neither names anything a seller
    // can look up or act on, so the sentence says a withdrawal has not finished and where to
    // find it, and this case asserts they are gone rather than merely reworded.
    expect(res.body.message).toContain("One of your withdrawals from this destination has not finished");
    expect(res.body.message).not.toContain("wd_999");
    expect(res.body.message).not.toContain("settling");
    expect(methods.update).not.toHaveBeenCalled();
  });

  it("reads every unfinished withdrawal, not only the two open states", async () => {
    methods.findFirst.mockResolvedValue(rowFor());
    seedWithdrawals([]);
    methods.update.mockImplementation(({ data }: any) => rowFor({ ...data }));

    await archivePayoutDestination(req({}, { id: "pm_1" }), response(), jest.fn());

    // The clause the read sends: everything outside the four finished states. A row in an
    // unrecognised state matches this and did not match `in: ["pending", "approved"]`.
    expect(withdrawals.findMany.mock.calls[0][0].where).toEqual({
      methodId: "pm_1",
      status: { notIn: ["declined", "cancelled", "paid", "failed"] },
    });
  });

  it("archives and records it when nothing is open on the destination", async () => {
    methods.findFirst.mockResolvedValue(rowFor());
    seedWithdrawals([{ id: "wd_1", status: "declined" }]);
    methods.update.mockImplementation(({ data }: any) => rowFor({ ...data }));

    const res = response();
    await archivePayoutDestination(req({}, { id: "pm_1" }), res, jest.fn());

    expect(res.statusCode).toBe(200);
    expect(methods.update.mock.calls[0][0].where).toEqual({ id: "pm_1" });
    expect(audits.create.mock.calls[0][0].data).toMatchObject({
      action: "archived",
      methodId: "pm_1",
      beforeMasked: "•••• 5678",
      afterMasked: null,
    });
  });

  it("refuses a destination that is not this shop's", async () => {
    methods.findFirst.mockResolvedValue(null);
    const res = response();
    await archivePayoutDestination(req({}, { id: "pm_other" }), res, jest.fn());
    expect(res.statusCode).toBe(404);
    expect(methods.update).not.toHaveBeenCalled();
  });
});

describe("C8: an admin never changes where a payout goes", () => {
  const routeFile = fs.readFileSync(
    path.join(__dirname, "../../apps/order-service/src/routes/order.routes.ts"),
    "utf8",
  );

  it("registers no admin route that changes a destination's destination", () => {
    // Every registration that mentions a payout destination, read as a block so the path and
    // the verb stay together across the line breaks a formatted registration has.
    const blocks =
      routeFile.match(/router\.(get|post|put|patch|delete)\([\s\S]*?\);/g) ?? [];
    const destinationRoutes = blocks.filter((block) => block.includes("payout-destinations"));
    // The three that exist, and every one of them is the seller's own.
    expect(destinationRoutes).toHaveLength(3);
    for (const block of destinationRoutes) {
      const path = block.match(/"(\/[^"]*)"/)?.[1] ?? "";
      expect(path.startsWith("/seller/payout-destinations")).toBe(true);
    }
    // The one admin route over a payout is the queue read, and it is a GET.
    const adminBlocks = blocks.filter((block) => block.includes("/admin/"));
    const adminWithdrawalBlocks = adminBlocks.filter((block) =>
      block.includes("seller-withdrawals"),
    );
    // Three now: the queue read, the decision, and the account check. The read is a GET; the
    // other two are POSTs on a request. None names a destination, which the next assertion
    // still holds to - and the account check's only write is the verification state, asserted
    // against the handler in admin-withdrawal-verify-account.spec.ts, because a route-level
    // test cannot see which column a handler writes.
    expect(adminWithdrawalBlocks).toHaveLength(3);
    expect(adminWithdrawalBlocks.filter((block) => block.startsWith("router.get("))).toHaveLength(1);
    const adminWriteBlocks = adminWithdrawalBlocks.filter(
      (block) => !block.startsWith("router.get("),
    );
    const decideBlock = adminWriteBlocks.find((block) => block.includes("/decide"));
    expect(decideBlock).toContain("adminCsrf");
    const checkBlock =
      adminWriteBlocks.find((block) => block.includes("/verify-account")) ?? "";
    expect(checkBlock).not.toBe("");
    expect(checkBlock).toContain("adminCsrf");
    // A limiter the static analysis can see: a literal express-rate-limit call in the chain,
    // not a name built elsewhere in the file. Built as a const, this route raised a CodeQL
    // "authorization but not rate-limited" alert with the limiter right there in the chain,
    // which is the form the query cannot resolve.
    expect(checkBlock).toContain("rateLimit({");
    expect(checkBlock).toContain('new RedisRateLimitStore("order-admin-withdrawal-check")');
    // In front of the guards, not behind them: a limiter behind the auth guard is behind the
    // thing it protects, and the analysis that decides whether a route is rate-limited only
    // counts a limiter in front of the authorization it guards. Registering it after
    // isAuthenticatedFresh is what raised the alert on this route.
    expect(checkBlock.indexOf("rateLimit({")).toBeLessThan(
      checkBlock.indexOf("isAuthenticatedFresh"),
    );
    // Every admin write in this group names a request, never a destination.
    for (const block of adminWriteBlocks) {
      expect(block).not.toContain("payout-destinations");
    }
    // No admin block names a destination at all.
    expect(adminBlocks.some((block) => block.includes("payout-destinations"))).toBe(false);

    // C6 and C10 on the registrations themselves: both writes carry the re-authentication
    // guard, and every route in the group carries the limiter helper. A route added later
    // without either fails here rather than shipping.
    const writeBlocks = destinationRoutes.filter((block) => !block.startsWith("router.get("));
    expect(writeBlocks).toHaveLength(2);
    for (const block of writeBlocks) {
      expect(block).toContain("requireRecentReauth");
      expect(block).toContain("sellerCsrf");
    }
    // Every route in the group mounts a limiter the static analysis can see. It is a named
    // express-rate-limit instance and not the repository's own helper, because the query
    // does not count the helper as a rate limiter - that is what CodeQL reported on this
    // branch. Each route gets its own bucket, so this checks per route rather than "some
    // limiter exists somewhere in the file".
    const groupRoutes = blocks.filter(
      (entry) =>
        entry.includes("/seller/withdrawals") || entry.includes("/seller/payout-destinations"),
    );
    // The five the payout and withdrawal block had, plus the cancellation this branch adds.
    expect(groupRoutes).toHaveLength(6);
    const limiterNames = [
      "payoutDestinationsReadLimiter",
      "payoutDestinationWriteLimiter",
      "payoutDestinationArchiveLimiter",
      "withdrawalsReadLimiter",
      "withdrawalRequestLimiter",
      "withdrawalCancelLimiter",
    ];
    const definitionOf = (name: string) =>
      routeFile.match(new RegExp(`const ${name} = rateLimit\\([\\s\\S]*?\\n\\}\\);`))?.[0] ??
      "";
    for (const entry of groupRoutes) {
      expect(limiterNames.some((name) => entry.includes(name))).toBe(true);
    }
    for (const name of limiterNames) {
      expect(definitionOf(name)).toContain("new RedisRateLimitStore(");
    }
    // Six routes, six buckets: a limiter shared by two routes limits neither the way its
    // name says.
    const stores = limiterNames.map(
      (name) => definitionOf(name).match(/new RedisRateLimitStore\("([^"]+)"\)/)?.[1] ?? "",
    );
    expect(new Set(stores).size).toBe(limiterNames.length);
  });

  it("gives the admin queue a masked read that asks for no identifier", async () => {
    seedWithdrawals([
      {
        id: "wd_1",
        shopId: "shop_1",
        sellerId: "seller_1",
        amountMinor: 50000,
        currency: "EGP",
        methodType: "vodafone",
        methodMasked: "•••• 5678",
        status: "pending",
        methodId: "m_1",
        requestedAt: new Date("2026-12-08T10:00:00Z"),
      },
    ]);
    const res = response();
    await adminWithdrawalQueue({ user: { id: "admin_1" } }, res, jest.fn());

    const select = withdrawals.findMany.mock.calls[0][0].select;
    expect(select).not.toHaveProperty("methodIdentifierHash");
    // methodId is the destination row's own opaque id, read only to look up how old it is. It
    // identifies no account: the hash and ciphertext above are the identifiers, and stay unread.
    expect(select).toHaveProperty("methodId");
    expect(Object.keys(select)).not.toContain("identifierCiphertext");
    expect(res.body.withdrawals[0].methodMasked).toBe("•••• 5678");
  });
});
