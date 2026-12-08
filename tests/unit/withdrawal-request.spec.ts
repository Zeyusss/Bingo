// Asking to be paid: the refusals, in the order a seller meets them, and the one write.
//
// The decision is a pure function, so every branch below is the rule itself rather than a
// mock's idea of it. The last test drives the route and proves it uses the same availability
// constant the wallet read uses - the amount is not offered by one and refused by the other.
jest.mock("@packages/libs/prisma", () => ({
  __esModule: true,
  default: {
    shops: { findUnique: jest.fn() },
    seller_payout_methods: { findFirst: jest.fn() },
    withdrawal_requests: {
      findUnique: jest.fn(),
      findMany: jest.fn(),
      create: jest.fn(),
    },
    withdrawal_holds: { create: jest.fn() },
    $transaction: jest.fn(),
  },
}));
jest.mock("../../apps/order-service/src/utils/seller-ledger-write", () => ({
  __esModule: true,
  readShopLedger: jest.fn(),
  heldMinorForShop: jest.fn(),
}));

import prisma from "@packages/libs/prisma";
import {
  heldMinorForShop,
  readShopLedger,
} from "../../apps/order-service/src/utils/seller-ledger-write";
import {
  IDEMPOTENCY_KEY_MIN,
  decideWithdrawalRequest,
  requestWithdrawal,
} from "../../apps/order-service/src/controllers/order/withdrawals";
import {
  commitWithdrawalRequest,
  withdrawalRetryDelayMsFor,
} from "../../apps/order-service/src/utils/withdrawal-commit";
import {
  WITHDRAWALS_CLOSED_REASON,
  WITHDRAWALS_OPEN,
} from "@packages/utils/seller-payout-destinations";

const NOW = new Date("2026-12-10T12:00:00Z");

const destination = (overrides: Record<string, any> = {}) => ({
  id: "pm_1",
  type: "vodafone",
  masked: "•••• 5678",
  identifierHash: "hash_5678",
  payableAfter: new Date("2026-12-09T12:00:00Z"),
  archivedAt: null,
  ...overrides,
});

const base = (overrides: Record<string, any> = {}) => ({
  now: NOW,
  shopId: "shop_1",
  sellerId: "seller_1",
  idempotencyKey: "wd-key-0001",
  currency: "EGP",
  amountMinor: 50_000,
  destination: destination(),
  existingForKey: null,
  availableMinor: 500_000,
  sentTodayMinor: 0,
  sentThisMonthMinor: 0,
  withdrawalsOpen: true,
  ...overrides,
});

const refusalOf = (overrides: Record<string, any> = {}) => {
  const decision = decideWithdrawalRequest(base(overrides));
  return decision.ok ? null : { status: decision.status, message: decision.message };
};

describe("the request that is written", () => {
  it("carries the destination as it read, and the currency the amount is in", () => {
    const decision = decideWithdrawalRequest(base());
    expect(decision).toMatchObject({ ok: true, status: 201, replay: false });
    if (!decision.ok) throw new Error("expected a create");
    expect(decision.create).toMatchObject({
      shopId: "shop_1",
      sellerId: "seller_1",
      amountMinor: 50_000,
      currency: "EGP",
      methodId: "pm_1",
      methodType: "vodafone",
      methodIdentifierHash: "hash_5678",
      methodMasked: "•••• 5678",
      status: "pending",
      idempotencyKey: "wd-key-0001",
    });
    // The snapshot is the destination, not a pointer to it: no live read is needed to send.
    expect(decision.create).not.toHaveProperty("destination");
  });

  it("defaults the currency to EGP when the request says nothing", () => {
    const decision = decideWithdrawalRequest(base({ currency: null }));
    if (!decision.ok) throw new Error("expected a create");
    expect(decision.create?.currency).toBe("EGP");
  });
});

describe("the same request twice", () => {
  it("is answered with the row that already exists, not a second one", () => {
    const decision = decideWithdrawalRequest(
      base({
        existingForKey: {
          id: "wd_1",
          shopId: "shop_1",
          amountMinor: 50_000,
          currency: "EGP",
          methodId: "pm_1",
        },
      }),
    );
    expect(decision).toMatchObject({ ok: true, status: 200, replay: true });
  });

  it("is refused when the same key names a different amount", () => {
    expect(
      refusalOf({
        existingForKey: {
          id: "wd_1",
          shopId: "shop_1",
          amountMinor: 40_000,
          currency: "EGP",
          methodId: "pm_1",
        },
      }),
    ).toMatchObject({ status: 409 });
  });

  it("is refused when the same key names another destination", () => {
    expect(
      refusalOf({
        existingForKey: {
          id: "wd_1",
          shopId: "shop_1",
          amountMinor: 50_000,
          currency: "EGP",
          methodId: "pm_other",
        },
      }),
    ).toMatchObject({ status: 409 });
  });

  it("needs a key at all", () => {
    expect(refusalOf({ idempotencyKey: "short" })).toMatchObject({ status: 400 });
    expect(IDEMPOTENCY_KEY_MIN).toBe(8);
  });

});

// The cap is enforced by the commit, not by the decision: the decision reads the balance
// once, so two requests made together both pass it. These cases drive the retry-and-refuse
// path against a client that stands in for the database; whether two transactions really
// cannot both commit is a claim about Mongo, and the integration spec is where that is
// measured.
describe("the commit that enforces the cap", () => {
  const commitClient = (options: { pending?: number[]; keys?: string[]; conflictOnce?: boolean } = {}) => {
    const state = {
      pending: [...(options.pending ?? [])],
      keys: new Set<string>(options.keys ?? []),
      conflict: options.conflictOnce === true,
    };
    const tx = {
      withdrawal_holds: {
        updateMany: jest.fn(async () => {
          if (state.conflict) {
            state.conflict = false;
            throw Object.assign(new Error("WriteConflict"), { code: "P2034" });
          }
          return { count: 1 };
        }),
      },
      withdrawal_requests: {
        findMany: jest.fn(async () => state.pending.map((amountMinor) => ({ amountMinor }))),
        create: jest.fn(async ({ data }: any) => {
          if (state.keys.has(String(data.idempotencyKey))) {
            throw Object.assign(new Error("duplicate key"), { code: "P2002" });
          }
          state.keys.add(String(data.idempotencyKey));
          state.pending.push(Number(data.amountMinor));
          return { id: `wd_${state.pending.length}`, ...data };
        }),
      },
    };
    const client = {
      withdrawal_holds: {
        create: jest.fn(async () => {
          if (state.keys.has("hold")) throw Object.assign(new Error("duplicate"), { code: "P2002" });
          state.keys.add("hold");
          return { id: "hold_1" };
        }),
      },
      withdrawal_requests: {
        ...tx.withdrawal_requests,
        findUnique: jest.fn(async ({ where }: any) =>
          state.keys.has(String(where.idempotencyKey))
            ? { id: "wd_1", idempotencyKey: where.idempotencyKey, amountMinor: 10_000 }
            : null,
        ),
      },
      $transaction: jest.fn(async (cb: any) => cb(tx)),
    };
    return { client, state, tx };
  };

  const request = (amountMinor: number, idempotencyKey: string) => ({
    shopId: "shop_1",
    sellerId: "seller_1",
    amountMinor,
    currency: "EGP",
    status: "pending",
    idempotencyKey,
  });

  it("writes the request when the shop has the headroom", async () => {
    const { client } = commitClient();
    const committed = await commitWithdrawalRequest(
      request(10_000, "wd-key-0001"),
      "wd-key-0001",
      { shopId: "shop_1", capMinor: 10_000 },
      client as any,
    );
    expect(committed.ok).toBe(true);
    expect((committed as any).replay).toBe(false);
    expect(client.$transaction).toHaveBeenCalledTimes(1);
  });

  it("refuses a second request that no longer fits, after the conflict is retried", async () => {
    // The shape of the race: the first request committed 100.00 of a 100.00 balance, and
    // the second was aborted on the shared document. Its retry re-reads the pending rows -
    // now including the winner - and refuses instead of committing a second 100.00.
    const { client } = commitClient({ pending: [10_000], conflictOnce: true });
    const committed = await commitWithdrawalRequest(
      request(10_000, "wd-key-0002"),
      "wd-key-0002",
      { shopId: "shop_1", capMinor: 10_000 },
      client as any,
    );
    expect(committed).toMatchObject({ ok: false, reason: "no-headroom", pendingMinor: 10_000 });
    // Two attempts: the first lost the conflict, the second read the winner's row.
    expect((committed as any).attempts).toBe(2);
    expect(client.$transaction).toHaveBeenCalledTimes(2);
    expect(client.withdrawal_requests.create).not.toHaveBeenCalled();
  });

  it("answers a key that was written by another request with that row, not a second one", async () => {
    const { client } = commitClient({ keys: ["wd-key-0001"] });
    const committed = await commitWithdrawalRequest(
      request(10_000, "wd-key-0001"),
      "wd-key-0001",
      { shopId: "shop_1", capMinor: 10_000 },
      client as any,
    );
    expect(committed.ok).toBe(true);
    expect((committed as any).replay).toBe(true);
    expect((committed as any).row.idempotencyKey).toBe("wd-key-0001");
  });

  it("lets a real write failure through instead of reporting a replay", async () => {
    const { client, tx } = commitClient();
    (tx.withdrawal_requests.create as jest.Mock).mockRejectedValueOnce(new Error("write failed"));
    await expect(
      commitWithdrawalRequest(request(10_000, "wd-key-0003"), "wd-key-0003", {
        shopId: "shop_1",
        capMinor: 10_000,
      }, client as any),
    ).rejects.toThrow("write failed");
    expect(client.withdrawal_requests.findUnique).not.toHaveBeenCalled();
  });

  it("refuses loudly when the conflict does not clear instead of committing anyway", async () => {
    const { client, tx } = commitClient();
    (tx.withdrawal_holds.updateMany as jest.Mock).mockRejectedValue(
      Object.assign(new Error("WriteConflict"), { code: "P2034" }),
    );
    const committed = await commitWithdrawalRequest(
      request(10_000, "wd-key-0004"),
      "wd-key-0004",
      { shopId: "shop_1", capMinor: 10_000 },
      client as any,
    );
    expect(committed).toMatchObject({ ok: false, reason: "busy" });
    expect(client.withdrawal_requests.create).not.toHaveBeenCalled();
  });

  it("answers with the headroom, not with contention, when the total already refuses the amount", async () => {
    // Ten requests at one shop used to split their answers between "busy" and "no
    // headroom", and the busy ones sent the seller to retry a request that could never
    // fit. The final read outside the retry loop settles it on the facts.
    const { client, tx } = commitClient({ pending: [10_000] });
    (tx.withdrawal_holds.updateMany as jest.Mock).mockRejectedValue(
      Object.assign(new Error("WriteConflict"), { code: "P2034" }),
    );
    const committed = await commitWithdrawalRequest(
      request(10_000, "wd-key-0005"),
      "wd-key-0005",
      { shopId: "shop_1", capMinor: 10_000 },
      client as any,
    );
    expect(committed).toMatchObject({ ok: false, reason: "no-headroom", pendingMinor: 10_000 });
    expect(client.withdrawal_requests.create).not.toHaveBeenCalled();
  });

  it("queues two requests from one process instead of letting them collide", async () => {
    // A double click is two requests in the same process. They are serialized here so the
    // second reads the first's committed row, instead of both colliding on the hold
    // document and spending their retries on each other.
    const { client, tx } = commitClient();
    let inFlight = 0;
    let overlaps = 0;
    const transaction = client.$transaction;
    client.$transaction = jest.fn(async (cb: any) => {
      inFlight += 1;
      if (inFlight > 1) overlaps += 1;
      try {
        await new Promise((resolve) => setTimeout(resolve, 2));
        return await transaction(cb);
      } finally {
        inFlight -= 1;
      }
    });

    const outcomes = await Promise.all([
      commitWithdrawalRequest(request(10_000, "wd-key-0010"), "wd-key-0010", {
        shopId: "shop_1",
        capMinor: 20_000,
      }, client as any),
      commitWithdrawalRequest(request(10_000, "wd-key-0011"), "wd-key-0011", {
        shopId: "shop_1",
        capMinor: 20_000,
      }, client as any),
    ]);

    expect(outcomes.every((outcome) => outcome.ok)).toBe(true);
    expect(outcomes.map((outcome: any) => outcome.attempts)).toEqual([1, 1]);
    expect(overlaps).toBe(0);
    expect(tx.withdrawal_requests.create).toHaveBeenCalledTimes(2);
  });

  it("waits a randomised, growing, capped pause before each retry", () => {
    // Two immediate retries put every loser back in the same order at the same moment, so
    // they collide again and exhaust together. The pause has to grow, stay small, and vary
    // or it just moves the lockstep.
    for (let attempt = 1; attempt <= 8; attempt += 1) {
      const draws = Array.from({ length: 200 }, () => withdrawalRetryDelayMsFor(attempt));
      const ceiling = Math.min(40, 4 * 2 ** (attempt - 1));
      expect(Math.max(...draws)).toBeLessThanOrEqual(ceiling);
      expect(Math.min(...draws)).toBeGreaterThanOrEqual(0);
      expect(new Set(draws.map((draw) => draw.toFixed(3))).size).toBeGreaterThan(1);
    }
    // Growing, and capped so a refusal never becomes a wait a seller would notice.
    expect(withdrawalRetryDelayMsFor(1)).toBeLessThanOrEqual(4);
    expect(withdrawalRetryDelayMsFor(20)).toBeLessThanOrEqual(40);
  });

  it("holds both transactions at the read when a hook asks it to", async () => {
    // The seam the integration case uses to force the overlap. It has to run between the
    // pending read and the bump, which is the only place the conflict can be provoked.
    const { client, tx } = commitClient();
    const order: string[] = [];
    (tx.withdrawal_requests.findMany as jest.Mock).mockImplementation(async () => {
      order.push("read");
      return [];
    });
    (tx.withdrawal_holds.updateMany as jest.Mock).mockImplementation(async () => {
      order.push("bump");
      return { count: 1 };
    });
    await commitWithdrawalRequest(
      request(10_000, "wd-key-0006"),
      "wd-key-0006",
      { shopId: "shop_1", capMinor: 10_000 },
      client as any,
      { afterPendingRead: async () => { order.push("barrier"); } },
    );
    expect(order).toEqual(["read", "barrier", "bump"]);
  });
});

describe("what is refused, in the order it is refused", () => {
  it("a destination that is not there, or is archived", () => {
    expect(refusalOf({ destination: null })).toMatchObject({ status: 404 });
    expect(refusalOf({ destination: destination({ archivedAt: NOW }) })).toMatchObject({
      status: 404,
    });
  });

  it("a rail this platform cannot pay, with the rail's own reason", () => {
    const refusal = refusalOf({
      destination: destination({ type: "paypal", masked: "•••• test" }),
    });
    expect(refusal).toMatchObject({ status: 409 });
    expect(refusal?.message).toMatch(/Egypt is not one of them/);
  });

  it("a currency the destination's rail cannot pay", () => {
    const refusal = refusalOf({ currency: "USD" });
    expect(refusal).toMatchObject({ status: 400 });
    expect(refusal?.message).toMatch(/paid in EGP/);
    expect(refusalOf({ currency: "usd" })).toMatchObject({ status: 400 });
    expect(refusalOf({ currency: "pounds" })).toMatchObject({ status: 400 });
  });

  it("a payout inside the cooling period, with the time it opens", () => {
    const refusal = refusalOf({
      destination: destination({ payableAfter: new Date("2026-12-11T12:00:00Z") }),
    });
    expect(refusal).toMatchObject({ status: 409 });
    expect(refusal?.message).toMatch(/can be paid in 24 hours/);
  });

  it("an amount below the rail's minimum, and one above the wallet's cap", () => {
    expect(refusalOf({ amountMinor: 0 })).toMatchObject({ status: 400 });
    expect(
      refusalOf({ destination: destination({ type: "bank_card" }), amountMinor: 400 }),
    ).toMatchObject({ status: 400 });
    const capped = refusalOf({ amountMinor: 6_000_001 });
    expect(capped).toMatchObject({ status: 400 });
    expect(capped?.message).toMatch(/capped at 60000.00 EGP/);
  });

  it("an amount the wallet does not have", () => {
    const refusal = refusalOf({ amountMinor: 300_000, availableMinor: 250_000 });
    expect(refusal).toMatchObject({ status: 409 });
    expect(refusal?.message).toBe("You can request up to 2500.00 EGP right now.");
  });

  it("everything when withdrawals are not open, and that is the shared constant", () => {
    expect(WITHDRAWALS_OPEN).toBe(false);
    const refusal = refusalOf({ withdrawalsOpen: WITHDRAWALS_OPEN });
    expect(refusal).toMatchObject({ status: 409 });
    expect(refusal?.message).toBe(WITHDRAWALS_CLOSED_REASON);
  });
});

describe("the route", () => {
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

  beforeEach(() => {
    jest.clearAllMocks();
    (prisma.shops.findUnique as jest.Mock).mockResolvedValue({ id: "shop_1" });
    (prisma.seller_payout_methods.findFirst as jest.Mock).mockResolvedValue({
      id: "pm_1",
      type: "vodafone",
      identifierHash: "hash_5678",
      identifierLast4: "5678",
      // Already through its cooling period: these two tests are about what comes after.
      payableAfter: new Date(Date.now() - 60 * 60 * 1000),
      archivedAt: null,
    });
    (prisma.withdrawal_requests.findUnique as jest.Mock).mockResolvedValue(null);
    (prisma.withdrawal_requests.findMany as jest.Mock).mockResolvedValue([]);
    (readShopLedger as jest.Mock).mockResolvedValue([
      {
        direction: "credit",
        entryType: "earning",
        amountMinor: 500_000,
        availableAt: new Date("2026-12-01T00:00:00Z"),
      },
    ]);
    (heldMinorForShop as jest.Mock).mockResolvedValue(0);
  });

  it("refuses with the wallet's own reason and writes no request", async () => {
    const res = response();
    await requestWithdrawal(
      {
        seller: { id: "seller_1" },
        body: { methodId: "pm_1", amountMinor: 50_000, idempotencyKey: "wd-key-0001" },
      },
      res,
      jest.fn(),
    );
    expect(res.statusCode).toBe(409);
    expect(res.body.message).toBe(WITHDRAWALS_CLOSED_REASON);
    expect(prisma.withdrawal_requests.create).not.toHaveBeenCalled();
  });

  it("counts the shop's pending requests against what is available", async () => {
    (prisma.withdrawal_requests.findMany as jest.Mock).mockImplementation(
      ({ where }: any) =>
        where.status === "pending"
          ? Promise.resolve([{ amountMinor: 490_000 }])
          : Promise.resolve([]),
    );
    const res = response();
    await requestWithdrawal(
      {
        seller: { id: "seller_1" },
        body: { methodId: "pm_1", amountMinor: 50_000, idempotencyKey: "wd-key-0002" },
      },
      res,
      jest.fn(),
    );
    expect(res.statusCode).toBe(409);
    expect(res.body.message).toBe("You can request up to 100.00 EGP right now.");
  });
});
