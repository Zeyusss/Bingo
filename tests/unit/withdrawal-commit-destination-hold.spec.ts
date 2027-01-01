// The destination hold, re-asserted where the row is written.
//
// `decideWithdrawalRequest` refuses a destination that is still inside its hold and answers the
// seller with the sentence naming the instant it opens. That is the sentence; this is the
// guarantee. A check the caller performs is a check a second caller can skip, and the
// destination-swap defence is worth nothing if the one path that writes the withdrawal row does not
// make it - the same shape as the cap, which is enforced inside the commit for exactly this reason.
//
// The commit reads the destination inside its own transaction, so a destination archived or
// replaced between the decision and the write is refused too, in the same words.
jest.mock("@packages/libs/prisma", () => ({ __esModule: true, default: {} }));

import { commitWithdrawalRequest } from "../../apps/order-service/src/utils/withdrawal-commit";
import { coolingSentence } from "@packages/utils/seller-payout-destinations";

const SHOP = "0123456789abcdef01234567";
const METHOD = "0123456789abcdef01234568";
const HOUR = 60 * 60 * 1000;

/** A transaction client whose destination row the case decides, and whose writes are recorded. */
const clientFor = (fixture: Record<string, unknown> | null) => {
  // The row a destination read answers: this shop's, this id, unless the case says otherwise - which
  // is what makes the other-shop case below a case rather than a fixture.
  const destination = fixture ? { id: METHOD, shopId: SHOP, ...fixture } : null;
  const writes: any[] = [];
  const tx = {
    withdrawal_requests: {
      aggregateRaw: async () => [],
      create: async ({ data }: any) => {
        writes.push(data);
        return data;
      },
      findUnique: async () => null,
      findFirst: async () => null,
    },
    withdrawal_holds: { updateMany: async () => ({ count: 1 }) },
    // The read is by id AND shop, so the double has to honour both: a case about another shop's
    // destination is only a case if the clause it is refused by is the one the double applies.
    seller_payout_methods: {
      findFirst: async ({ where }: any) => {
        if (!destination) return null;
        if (where?.id !== undefined && String(where.id) !== String((destination as any).id ?? "")) return null;
        if (where?.shopId !== undefined && String(where.shopId) !== String((destination as any).shopId ?? SHOP)) {
          return null;
        }
        return destination;
      },
    },
  };
  const client: any = {
    ...tx,
    withdrawal_holds: { ...tx.withdrawal_holds, create: async () => ({}) },
    $transaction: async (fn: any) => fn(tx),
  };
  return { client, writes };
};

const row = () => ({
  shopId: SHOP,
  sellerId: "seller-1",
  amountMinor: 10_000,
  currency: "EGP",
  methodId: METHOD,
  methodType: "vodafone",
  methodIdentifierHash: "hash-1",
  methodMasked: "•••• 5678",
  status: "pending",
  idempotencyKey: "wd-key-1",
});

it("refuses a destination that is still inside its hold, and writes no row", async () => {
  const payableAfter = new Date(Date.now() + 6 * HOUR);
  const { client, writes } = clientFor({ payableAfter, archivedAt: null });

  const outcome = await commitWithdrawalRequest(row() as any, "wd-key-1", { shopId: SHOP, capMinor: 500_000 }, client);

  expect(outcome).toMatchObject({ ok: false, reason: "destination-closed" });
  // The sentence is the composer's, not a second wording: the same one the decision hands the seller
  // and the same one the page prints under the picker.
  expect((outcome as any).message).toBe(coolingSentence({ payableAfter }));
  expect(writes).toEqual([]);
});

it("commits once the hold has passed", async () => {
  // The control: the same row with a date in the past is written, so the case above is measuring the
  // hold and not the fixture.
  const { client, writes } = clientFor({ payableAfter: new Date(Date.now() - HOUR), archivedAt: null });

  const outcome = await commitWithdrawalRequest(row() as any, "wd-key-1", { shopId: SHOP, capMinor: 500_000 }, client);

  expect(outcome).toMatchObject({ ok: true });
  expect(writes).toHaveLength(1);
});

it("refuses a destination that was archived after the decision read it", async () => {
  const { client, writes } = clientFor({ payableAfter: null, archivedAt: new Date() });

  const outcome = await commitWithdrawalRequest(row() as any, "wd-key-1", { shopId: SHOP, capMinor: 500_000 }, client);

  expect(outcome).toMatchObject({ ok: false, reason: "destination-closed" });
  expect(String((outcome as any).message)).toContain("removed");
  expect(writes).toEqual([]);
});

it("refuses a destination that is gone, rather than writing against an id it could not read", async () => {
  const { client, writes } = clientFor(null);

  const outcome = await commitWithdrawalRequest(row() as any, "wd-key-1", { shopId: SHOP, capMinor: 500_000 }, client);

  expect(outcome).toMatchObject({ ok: false, reason: "destination-closed" });
  expect(writes).toEqual([]);
});

it("refuses a destination that belongs to another shop, even with its id in hand", async () => {
  // The read is scoped to the shop as well as the id, so an id from another shop is a refusal and not
  // a match. Without the case the clause could be dropped and every other case here would still pass:
  // the double answered whatever destination it was handed, which is the shape of a right line with
  // nothing that can go red for it.
  const { client, writes } = clientFor({
    id: METHOD,
    shopId: "0123456789abcdef0123beef",
    payableAfter: null,
    archivedAt: null,
  });

  const outcome = await commitWithdrawalRequest(row() as any, "wd-key-1", { shopId: SHOP, capMinor: 500_000 }, client);

  expect(outcome).toMatchObject({ ok: false, reason: "destination-closed" });
  expect(writes).toEqual([]);
});
