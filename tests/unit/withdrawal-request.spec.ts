// Asking to be paid: the refusals, in the order a seller meets them, and the one write.
//
// The decision is a pure function, so every branch below is the rule itself rather than a
// mock's idea of it. The last test drives the route and proves it uses the same availability
// constant the wallet read uses - the amount is not offered by one and refused by the other.
import { asTransactionHandle } from "../helpers/interactive-transaction-fixture";

jest.mock("@packages/libs/prisma", () => ({
  __esModule: true,
  default: {
    shops: { findUnique: jest.fn() },
    seller_payout_methods: { findFirst: jest.fn() },
    withdrawal_requests: {
      findUnique: jest.fn(),
      findMany: jest.fn(),
      create: jest.fn(),
      // The pending rows the cap is enforced on are read raw now: a typed filter on `shopId`
      // cannot ask an `@db.ObjectId` column for the plain string it also holds, and a request it
      // cannot see is a cap that lets the payout through.
      aggregateRaw: jest.fn(async () => []),
    },
    withdrawal_holds: { create: jest.fn() },
    // The route reads the platform's settings row for two things: the smallest withdrawal, and
    // whether the door is open. Both reads are stubbed from the one variable below, so a case can set
    // the switch the way an admin sets it and put it back.
    site_config: { findFirst: jest.fn() },
    $transaction: jest.fn(),
  },
}));
jest.mock("../../apps/order-service/src/utils/seller-ledger-write", () => ({
  __esModule: true,
  readShopLedger: jest.fn(),
  heldMinorForShop: jest.fn(),
  reservedRefundHoldMinorForShop: jest.fn(),
}));

import prisma from "@packages/libs/prisma";
import {
  heldMinorForShop,
  readShopLedger,
  reservedRefundHoldMinorForShop,
} from "../../apps/order-service/src/utils/seller-ledger-write";
import {
  IDEMPOTENCY_KEY_MIN,
  decideWithdrawalRequest,
  requestWithdrawal,
} from "../../apps/order-service/src/controllers/order/withdrawals";
import { WalletFiguresUnreadable } from "@packages/utils/seller-ledger";
import { withdrawalCeiling } from "@packages/utils/seller-withdrawal-ceiling";
import {
  commitWithdrawalRequest,
  withdrawalRetryDelayMsFor,
} from "../../apps/order-service/src/utils/withdrawal-commit";
import {
  WITHDRAWALS_CLOSED_REASON,
} from "@packages/utils/seller-payout-destinations";

const NOW = new Date("2026-12-10T12:00:00Z");

// What the admin dashboard's switch holds for this file. Open, because every case but the one that
// names the closed refusal is about something else; a case that changes it puts it back.
let switchStored: unknown = true;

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
    if (!decision.ok || decision.replay) throw new Error("expected a create");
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
    if (!decision.ok || decision.replay) throw new Error("expected a create");
    expect(decision.create.currency).toBe("EGP");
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
    ).toMatchObject({
      status: 409,
      message:
        "This did not go through: it repeats an earlier withdrawal you asked for, but with a different amount or destination. Nothing new was created and nothing was changed. Start the request again from this page.",
    });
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
    ).toMatchObject({
      status: 409,
      message:
        "This did not go through: it repeats an earlier withdrawal you asked for, but with a different amount or destination. Nothing new was created and nothing was changed. Start the request again from this page.",
    });
  });

  it("is refused when the same key names another shop's request, in the same words", () => {
    // The branch the route cannot reach - it reads the key by (shop, key) - and the sentence the
    // arm that does reach it sends: another shop's row holds the id, so there is no earlier
    // withdrawal of this seller's to name.
    expect(
      refusalOf({
        existingForKey: {
          id: "wd_1",
          shopId: "shop_other",
          amountMinor: 50_000,
          currency: "EGP",
          methodId: "pm_1",
        },
      }),
    ).toMatchObject({
      status: 409,
      message:
        "This request was not created and nothing was changed. Start it again from this page.",
    });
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
  const commitClient = (options: {
    pending?: number[];
    /** Rows stated by the case itself, for the shapes an amount array cannot express. */
    pendingRows?: Array<Record<string, unknown>>;
    keys?: string[];
    conflictOnce?: boolean;
  } = {}) => {
    const state = {
      pending: [...(options.pending ?? [])],
      // Keyed the way the unique index is: per shop. A bare key set would make the fake
      // refuse a collision the database no longer has, and would hide the cross-shop case
      // these cases exist for.
      keys: new Set<string>((options.keys ?? []).map((key) => `shop_1::${key}`)),
      conflict: options.conflictOnce === true,
    };
    const tx = {
      // The commit re-reads the destination inside its own transaction and refuses a cooling or
      // retired one. These cases are about the cap, so the destination is open and archived-free.
      seller_payout_methods: {
        findFirst: jest.fn(async () => ({ payableAfter: null, archivedAt: null })),
      },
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
        findMany: jest.fn(async () =>
          options.pendingRows ?? state.pending.map((amountMinor) => ({ amountMinor })),
        ),
        // The same rows through the raw path: the cap's read is the raw one now.
        aggregateRaw: jest.fn(async () =>
          (options.pendingRows ?? state.pending.map((amountMinor) => ({ amountMinor }))).map(
            (row: any, index: number) => ({
              _id: { $oid: `wd-${index}` },
              status: "pending",
              ...("amountMinor" in row ? { amountMinor: row.amountMinor } : {}),
            }),
          ),
        ),
        create: jest.fn(async ({ data }: any) => {
          const composite = `${String(data.shopId)}::${String(data.idempotencyKey)}`;
          if (state.keys.has(composite)) {
            throw Object.assign(new Error("duplicate key"), { code: "P2002" });
          }
          state.keys.add(composite);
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
        findUnique: jest.fn(async ({ where }: any) => {
          const composite = where?.shopId_idempotencyKey;
          if (!composite) return null;
          const key = `${String(composite.shopId)}::${String(composite.idempotencyKey)}`;
          return state.keys.has(key)
            ? {
                id: "wd_1",
                shopId: String(composite.shopId),
                idempotencyKey: String(composite.idempotencyKey),
                amountMinor: 10_000,
              }
            : null;
        }),
        findFirst: jest.fn(async () => null),
      },
      $transaction: jest.fn(async (cb: any) => cb(asTransactionHandle(tx))),
    };
    return { client, state, tx };
  };

  // The row the commit is handed is the schema's create input, field for field. Typing the
  // transaction callbacks made the parameter that type, so a fixture short of the destination
  // snapshot no longer compiles: these are the same four fields the decision itself writes
  // (methodId, methodType, methodIdentifierHash, methodMasked), taken from the arms spec's row.
  const request = (amountMinor: number, idempotencyKey: string) => ({
    shopId: "shop_1",
    sellerId: "seller_1",
    amountMinor,
    currency: "EGP",
    methodId: "pm_1",
    methodType: "vodafone",
    methodIdentifierHash: "hash_5678",
    methodMasked: "•••• 5678",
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

  it("refuses when a pending request's amount was not read", async () => {
    // The total the cap is enforced on inside the transaction. A row read as zero is a request
    // subtracted as nothing, so a second payout commits against money already spoken for.
    const { client } = commitClient({ pendingRows: [{}] });

    const committed = await commitWithdrawalRequest(
      request(10_000, "wd-key-0009"),
      "wd-key-0009",
      { shopId: "shop_1", capMinor: 10_000 },
      client as any,
    ).catch((thrown: any) => thrown);

    expect(committed).toBeInstanceOf(WalletFiguresUnreadable);
    expect(committed.detail).toContain("pendingMinorFor");
    expect(client.withdrawal_requests.create).not.toHaveBeenCalled();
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

  it("refuses a row that belongs to another shop instead of answering it as a replay", async () => {
    // The hole the composite index closes, tested at the layer that would still be wrong
    // if the index were missing: the duplicate was against shop_2's key, and the row it
    // collided with carries shop_2's amount, destination and status. Answering it as a
    // replay would hand shop_1 another shop's withdrawal and tell it its request landed.
    const { client, tx } = commitClient();
    // The collision itself: the create hits a key the database already holds.
    (tx.withdrawal_requests.create as jest.Mock).mockRejectedValueOnce(
      Object.assign(new Error("duplicate key"), { code: "P2002" }),
    );
    (client.withdrawal_requests.findUnique as jest.Mock).mockResolvedValueOnce({
      id: "wd_other",
      shopId: "shop_2",
      idempotencyKey: "wd-key-0001",
      amountMinor: 999_000,
    });

    const committed = await commitWithdrawalRequest(
      request(10_000, "wd-key-0001"),
      "wd-key-0001",
      { shopId: "shop_1", capMinor: 10_000 },
      client as any,
    );

    expect(committed).toEqual({ ok: false, reason: "key-conflict", attempts: 1 });
    expect((committed as any).row).toBeUndefined();
  });

  it("refuses when the composite index is not pushed and the collision is another shop's", async () => {
    // A database still carrying the old global key: the (shop, key) read finds nothing of
    // this shop's, and the bare-key read finds the other shop's row.
    const { client, tx } = commitClient();
    (tx.withdrawal_requests.create as jest.Mock).mockRejectedValueOnce(
      Object.assign(new Error("duplicate key"), { code: "P2002" }),
    );
    (client.withdrawal_requests.findUnique as jest.Mock).mockResolvedValueOnce(null);
    (client.withdrawal_requests.findFirst as jest.Mock).mockResolvedValueOnce({
      id: "wd_other",
      shopId: "shop_2",
      idempotencyKey: "wd-key-0001",
      amountMinor: 999_000,
    });

    const committed = await commitWithdrawalRequest(
      request(10_000, "wd-key-0001"),
      "wd-key-0001",
      { shopId: "shop_1", capMinor: 10_000 },
      client as any,
    );

    expect(committed).toEqual({ ok: false, reason: "key-conflict", attempts: 1 });
  });

  it("rethrows a vanished row's collision instead of answering it as a replay", async () => {
    // Both reads come back empty: the (shop, key) pair found nothing of this shop's, and
    // the bare key found nothing at all. The row the write collided with is gone, so
    // nothing of this shop's was written - and answering as a replay would tell the seller
    // their request landed and hand back a row that is not there. The failure is the
    // caller's to see.
    const { client, tx } = commitClient();
    (tx.withdrawal_requests.create as jest.Mock).mockRejectedValueOnce(
      Object.assign(new Error("duplicate key"), { code: "P2002" }),
    );
    (client.withdrawal_requests.findUnique as jest.Mock).mockResolvedValue(null);
    (client.withdrawal_requests.findFirst as jest.Mock).mockResolvedValue(null);

    await expect(
      commitWithdrawalRequest(request(10_000, "wd-key-0004"), "wd-key-0004", {
        shopId: "shop_1",
        capMinor: 10_000,
      }, client as any),
    ).rejects.toThrow("duplicate key");
    expect((client.withdrawal_requests.findFirst as jest.Mock)).toHaveBeenCalledWith({
      where: { idempotencyKey: "wd-key-0004" },
    });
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
    // The pending read is the raw one now, so this is the member that marks where it happened:
    // the seam has to sit between that read and the bump, and arming `findMany` marks nothing.
    (tx.withdrawal_requests.aggregateRaw as jest.Mock).mockImplementation(async () => {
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
    // The rule from the shared helper plus the instant it opens: the refusal is the last thing
    // a seller reads after pressing the button, so it says when as well as why not.
    expect(refusal?.message).toContain("cannot be paid out yet");
    expect(refusal?.message).toMatch(/It opens on \d{1,2} \w+ \d{4} at \d{2}:\d{2}/);
  });

  it("an amount below the rail's minimum, and one above the wallet's cap", () => {
    expect(refusalOf({ amountMinor: 0 })).toMatchObject({ status: 400 });
    expect(
      refusalOf({ destination: destination({ type: "bank_card" }), amountMinor: 400 }),
    ).toMatchObject({ status: 400 });
    const capped = refusalOf({ amountMinor: 6_000_001 });
    expect(capped).toMatchObject({ status: 400 });
    expect(capped?.message).toMatch(/capped at 60,000.00 EGP/);
  });

  it("an amount the wallet does not have", () => {
    const refusal = refusalOf({ amountMinor: 300_000, availableMinor: 250_000 });
    expect(refusal).toMatchObject({ status: 409 });
    expect(refusal?.message).toBe("You can request up to 2,500.00 EGP right now.");
  });

  it("everything when withdrawals are not open, and that is the shared refusal", () => {
    // Closed is passed in rather than inherited: the switch is a setting now and this function does
    // not read it, so a case that asserts the closed behaviour has to say so. A case that read a
    // default would have flipped meaning the day the setting changed, and gone on passing.
    const refusal = refusalOf({ withdrawalsOpen: false });
    expect(refusal).toMatchObject({ status: 409 });
    expect(refusal?.message).toBe(WITHDRAWALS_CLOSED_REASON);
  });

  it("everything when the caller read nothing at all, because not read is not open", () => {
    // The route reads the setting once and passes the answer, so `undefined` here means a caller that
    // forgot. It refuses rather than paying out: a silent open on a value nobody read is the failure
    // this whole switch is written to avoid, and the seller reads the same sentence a closed door
    // gives them.
    const { withdrawalsOpen: _unread, ...unread } = base();
    const decision = decideWithdrawalRequest(unread as any);
    expect(decision).toMatchObject({ ok: false, status: 409, message: WITHDRAWALS_CLOSED_REASON });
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
    // The pending rows are read raw now. Every case below arms `findMany` for the set it wants,
    // so the raw read is answered from that same stub: the shop id comes out of the pipeline's
    // own match, and the rows come back in the database's shape. A case that arms nothing gets
    // an empty read, which is the answer it asked for.
    (prisma.withdrawal_requests.aggregateRaw as jest.Mock).mockImplementation(async (args: any) => {
      const match = args?.pipeline?.[0]?.$match ?? {};
      const wanted = match.shopId?.$in ?? [];
      const shopId = wanted.map((value: any) => (value && typeof value === "object" ? value.$oid : value))[0];
      // The statuses travel with the shop, because the cases below answer by the set the query
      // asks for: a stub handed only the shop would answer "no pending rows" to every case.
      const statuses = match.status?.$in ?? [];
      const rows = await (prisma.withdrawal_requests.findMany as jest.Mock)({
        where: { shopId, status: { in: statuses } },
      });
      return (rows ?? []).map((row: any, index: number) => ({
        _id: { $oid: `wd-${index}` },
        status: row.status ?? "pending",
        ...("amountMinor" in row ? { amountMinor: row.amountMinor } : {}),
      }));
    });
    // The settings row the route reads twice: the switch (open unless a case closes it) and the
    // smallest withdrawal (nobody has set one here, so the platform default applies and no floor
    // refusal interferes with the cases below).
    (prisma.site_config.findFirst as jest.Mock).mockImplementation(async () => ({
      withdrawalsOpen: switchStored,
      withdrawalMinimumMinor: null,
    }));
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
    (reservedRefundHoldMinorForShop as jest.Mock).mockResolvedValue(0);
  });

  it("refuses with the wallet's own reason and writes no request", async () => {
    // The route reads the switch from the admin setting, so the closed state is set the way an admin
    // sets it and put back afterwards: a case that left the row behind would decide the state every
    // later case in this file runs in.
    switchStored = false;
    const res = response();
    try {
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
    } finally {
      switchStored = true;
    }
  });

  it("reads an existing key scoped to this shop, never by the key alone", async () => {
    // The key is the client's own value, so two shops can choose the same one. A read by
    // key alone answered the second shop with the first shop's withdrawal - its amount,
    // its masked destination - as a replay.
    const res = response();
    await requestWithdrawal(
      {
        seller: { id: "seller_1" },
        body: { methodId: "pm_1", amountMinor: 50_000, idempotencyKey: "wd-key-0003" },
      },
      res,
      jest.fn(),
    );

    expect(prisma.withdrawal_requests.findUnique).toHaveBeenCalledWith({
      where: { shopId_idempotencyKey: { shopId: "shop_1", idempotencyKey: "wd-key-0003" } },
    });
  });

  it("refuses when a pending request's amount was not read, instead of pricing against nothing", async () => {
    // The route's own pending sum, subtracted from available before the amount is checked. A row
    // read as zero here overstates what the seller can ask for, so the read refuses and the route
    // hands the refusal on rather than offering a ceiling built from a figure nobody read.
    (prisma.withdrawal_requests.findMany as jest.Mock).mockImplementation(async (args: any) => {
      const where = args?.where ?? {};
      if (where.shopId && where.status) return [{}];
      return [];
    });
    const res = response();
    const next = jest.fn();

    await requestWithdrawal(
      {
        seller: { id: "seller_1" },
        body: { methodId: "pm_1", amountMinor: 50_000, idempotencyKey: "wd-key-0011" },
      },
      res,
      next,
    );

    const handed = next.mock.calls[0]?.[0] ?? null;
    expect(handed).toBeInstanceOf(WalletFiguresUnreadable);
    expect(prisma.withdrawal_requests.create).not.toHaveBeenCalled();
  });

  it("counts the recipient's caps over Cairo's day and month, not UTC's", async () => {
    // 00:30 on 9 December in Cairo. A UTC window would sum from 00:00 UTC on the 9th and
    // let a payout made at 23:30 Cairo count against the rail's next day.
    jest.useFakeTimers().setSystemTime(new Date("2026-12-08T22:30:00Z"));
    try {
      const res = response();
      await requestWithdrawal(
        {
          seller: { id: "seller_1" },
          body: { methodId: "pm_1", amountMinor: 50_000, idempotencyKey: "wd-key-0005" },
        },
        res,
        jest.fn(),
      );

      const capReads = (prisma.withdrawal_requests.findMany as jest.Mock).mock.calls
        .map(([args]: any[]) => args.where)
        .filter((where: any) => where?.methodIdentifierHash);
      expect(capReads).toHaveLength(2);
      // The window sits on the open arm, which counts a request from the day it was asked for;
      // the paid arm carries the same instant against settledAt.
      const since = capReads
        .map((where: any) => new Date(where.OR.find((arm: any) => arm.requestedAt).requestedAt.gte).toISOString())
        .sort();
      // Cairo midnight on the 9th, and Cairo midnight on the 1st.
      expect(since).toEqual(["2026-11-30T22:00:00.000Z", "2026-12-08T22:00:00.000Z"]);
    } finally {
      jest.useRealTimers();
    }
  });

  it("counts a pending request toward the recipient's daily cap, before the rail refuses it", async () => {
    // Three pending 60,000 requests to one wallet all passed this check while only approved
    // rows were summed, and the rail refused the second at send time. The fake answers the
    // cap sum by the statuses the code asks for, so removing "pending" from the list makes
    // this case red instead of passing on a fake that answers everything.
    (prisma.withdrawal_requests.findMany as jest.Mock).mockImplementation(
      ({ where }: any) => {
        // The open arm is the one with a requestedAt window; the settled arm carries settledAt.
        const open = where.methodIdentifierHash
          ? where.OR?.find((arm: any) => arm.requestedAt)
          : null;
        if (open) {
          return Promise.resolve(
            open.status.in.includes("pending") ? [{ amountMinor: 5_900_000 }] : [],
          );
        }
        return Promise.resolve([]);
      },
    );
    const res = response();
    await requestWithdrawal(
      {
        seller: { id: "seller_1" },
        body: { methodId: "pm_1", amountMinor: 200_000, idempotencyKey: "wd-key-0004" },
      },
      res,
      jest.fn(),
    );

    expect(res.statusCode).toBe(400);
    expect(res.body.message).toMatch(/before the daily cap of 60,000.00 EGP/);
  });

  it("counts a payout that settled today against the recipient's cap, on the day it settled", async () => {
    // The blocking defect one status narrower than the one above: a paid payout left the sum, so
    // paying 60,000 at noon handed the seller a fresh day's cap the rail does not have. The fake
    // answers only the paid arm, keyed on settledAt, so dropping that arm from the sum leaves
    // this request accepted and the case red.
    (prisma.withdrawal_requests.findMany as jest.Mock).mockImplementation(
      ({ where }: any) => {
        const paid = where.methodIdentifierHash
          ? where.OR?.find((arm: any) => arm.settledAt)
          : null;
        return Promise.resolve(paid ? [{ amountMinor: 5_900_000 }] : []);
      },
    );
    const res = response();
    await requestWithdrawal(
      {
        seller: { id: "seller_1" },
        body: { methodId: "pm_1", amountMinor: 200_000, idempotencyKey: "wd-key-0006" },
      },
      res,
      jest.fn(),
    );

    expect(res.statusCode).toBe(400);
    expect(res.body.message).toMatch(/before the daily cap of 60,000.00 EGP/);
    // And the arm asks for a settled payout inside the window rather than any paid row: a
    // payout settled last week took last week's room.
    const where = (prisma.withdrawal_requests.findMany as jest.Mock).mock.calls
      .map(([args]: any[]) => args.where)
      .find((w: any) => w?.OR?.some((arm: any) => arm.settledAt));
    const paidArm = where.OR.find((arm: any) => arm.settledAt);
    expect(paidArm.settledAt).toEqual({ gte: expect.any(Date) });
    expect(paidArm.status.in).toEqual(["paid"]);
    expect(paidArm).not.toHaveProperty("requestedAt");
  });

  it("counts the shop's pending and approved requests against what is available", async () => {
    // The row is approved and nobody has paid it yet. Approval writes no debit - on this
    // branch nothing writes SELLER_ENTRY.withdrawal at all, the debit-on-pay arrives with
    // the decision slice - so an approved request is money the shop has already spoken for
    // and the next one must be measured against what is left. The fake answers the status
    // set the query asks for, so narrowing it back to "pending" returns nothing here and
    // this case goes red.
    (prisma.withdrawal_requests.findMany as jest.Mock).mockImplementation(
      ({ where }: any) => {
        const wanted: string[] =
          typeof where.status === "string" ? [where.status] : where.status?.in ?? [];
        return Promise.resolve(
          wanted.includes("approved") ? [{ amountMinor: 490_000 }] : [],
        );
      },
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

// A balance the caller could not read is not a zero balance, and the two states print different
// sentences. Both live in this file so a future edit that collapses them reds here rather than
// somewhere downstream: "up to 0.00 EGP" is a statement about the seller's money, and it must only
// be said when the read actually said zero.
describe("an unread balance is not a zero balance", () => {
  const UNREAD =
    "Your available balance could not be read just now, so this request cannot be checked. Nothing has been sent.";

  it("refuses for the read when the figure was never supplied", () => {
    expect(refusalOf({ availableMinor: undefined })).toEqual({ status: 409, message: UNREAD });
    expect(refusalOf({ availableMinor: null })).toEqual({ status: 409, message: UNREAD });
  });

  it("still refuses a genuine zero with the ceiling sentence, because that is a different fact", () => {
    expect(refusalOf({ availableMinor: 0 })).toEqual({
      status: 409,
      message: "You can request up to 0.00 EGP right now.",
    });
  });

  // The flag that used to say which of the two this was (`availableKnown`) is gone: nothing read
  // it, so it was a guard nobody held. The sentences below are the distinction now, and they are
  // the thing a seller reads - which is the only place the difference was ever visible.
  it("and the ceiling the page prints says which of the two it is", () => {
    const unread = withdrawalCeiling({ issuer: "vodafone", availableMinor: undefined });
    expect(unread.ceilingMinor).toBe(0);
    expect(unread.sentence).toBe(
      "We could not read your available balance just now, so the amount cannot be checked. Nothing has been sent.",
    );
    expect(unread.sentence).not.toContain("withdraw up to");

    const empty = withdrawalCeiling({ issuer: "vodafone", availableMinor: 0 });
    // A genuine zero under a channel's floor: the page names the figure it read and the floor it
    // cannot reach, which is a fact about the seller's money - and the opposite of the sentence
    // above, which names no figure at all because there is none to name.
    expect(empty.sentence).toBe(
      "You have 0.00 EGP available, and the smallest payout on this channel is 1.00 EGP, so nothing can be asked for yet.",
    );
  });
});
