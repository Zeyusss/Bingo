// Opening a case claims the help request.
//
// caseOpenedAt is written by this route and nowhere else, and it is never
// cleared, so it is the request's permanent record that a case was opened on it.
// The seller's answer reads it as one of the two conditions that make a request
// answerable, which means two writers touch one document: the open writes this
// field, the answer writes sellerFirstReplyAt.
//
// The write used to be an unconditional update, so it recorded a claim it had
// not won: a second open whose read happened before the first one committed
// still wrote the flag and still created a case row. It is an updateMany now,
// with the flag unset as its condition, and the loser answers 409 without
// creating anything.
// A distinct client inside the transaction, the way a real one is: with the same
// object handed back, a claim moved outside the callback passes just as happily,
// and claim-before-create is the whole point of this route.
import { asTransactionHandle } from "../helpers/interactive-transaction-fixture";

const tx = {
  order_cases: { aggregateRaw: jest.fn(async () => []), create: jest.fn() },
  help_requests: { updateMany: jest.fn() },
  // The order's frozen mark is the second claim: one transaction can take it from
  // unset, so two opens on two asks of one order cannot both create a case.
  orders: { updateMany: jest.fn() },
  case_events: { create: jest.fn() },
};
const prisma: any = {
  orders: { findUnique: jest.fn() },
  // Row 221: the case window reads the order's lines and their products' windows. This
  // fixture's order is written without lines, so the resolver answers the schema's ceiling
  // (30 days), not the platform default of 14: a read that cannot name the window gives the
  // widest one the product could have had. That number decides nothing here only because
  // these fixtures carry no deliveredAt, so the delivered clock is null and the window stays
  // open either way - which is exactly why naming the wrong constant in this comment would
  // sit here until someone adds a delivery date. A test that wants a seller's own window
  // sets it in its own fixture.
  order_items: { findMany: jest.fn(async () => []) },
  products: { findMany: jest.fn(async () => []) },

  // A working users.findMany on the outer client, answering with a different admin
  // than the transaction's pool does. The owner assertions below then fail on two
  // counts if the pick is moved out of the transaction, instead of passing because
  // this double happened to be missing the method.
  users: { findMany: jest.fn(async () => [{ id: "outer-admin" }]) },
  order_cases: { aggregateRaw: jest.fn(async () => []), findMany: jest.fn(async () => []), findFirst: jest.fn(), create: jest.fn() },
  help_requests: { findFirst: jest.fn(), findUnique: jest.fn(), updateMany: jest.fn() },
  case_events: { create: jest.fn() },
  $transaction: jest.fn(async (fn: any) => fn(asTransactionHandle(tx))),
};
prisma.__tx = tx;
// The admin pool the case's owner is picked from, inside the same transaction.
// One admin, so the pick is deterministic here; the picking itself is covered in
// case-owner.spec.ts.
(tx as any).users = { findMany: jest.fn(async () => [{ id: "admin-1" }]) };

jest.mock("@packages/libs/prisma", () => ({ __esModule: true, default: prisma }));
jest.mock("../../apps/order-service/src/utils/case-decision", () => ({
  // The reopen clears the marker its own decision left, so every factory that stubs this module
  // needs the member or the call is `undefined` at runtime and the suite passes for the wrong reason.
  clearDecidedMarker: jest.fn(async () => {}),
  decideCase: jest.fn(),
  settleManualRefund: jest.fn(),
  setFundsFrozen: jest.fn(async () => {}),
}));

// The case read signs photo URLs at read time through ImageKit, which this spec does not
// exercise: mocked so the module graph does not need the image service configured.
jest.mock("@packages/libs/imagekit/case-photos", () => ({
  isStoredCasePhotoPath: (path: unknown) => typeof path === "string" && path.startsWith("/case_photos/"),
  signedCasePhotoUrl: (path: string) => `https://signed.example${path}?expires=600`,
  uploadCasePhoto: jest.fn(async () => ({ fileId: "file-1", path: "/case_photos/p1.webp" })),
  deleteCasePhoto: jest.fn(async () => true),
}));
import { deleteCasePhoto } from "@packages/libs/imagekit/case-photos";
import { openCase } from "../../apps/order-service/src/controllers/order/cases";

const { setFundsFrozen } = require("../../apps/order-service/src/utils/case-decision");

const DAY = 24 * 60 * 60 * 1000;

const makeRes = () => {
  const res: any = {};
  res.status = jest.fn().mockReturnValue(res);
  res.json = jest.fn().mockReturnValue(res);
  return res;
};

const order = {
  id: "order-1",
  userId: "buyer-1",
  shopId: "shop-1",
  status: "Paid",
  isDeleted: false,
  estimatedDeliveryAt: null,
  refundStatus: null,
  fundsFrozenAt: null,
  openCaseId: null,
};

// Unlocked: the seller's 48 hours are up.
const helpRequest = {
  id: "req-1",
  orderId: "order-1",
  userId: "buyer-1",
  shopId: "shop-1",
  type: "damaged",
  // A request that says what happened: the open route refuses one that does not, so a
  // fixture with no message would be testing the refusal rather than the claim.
  message: "the box arrived crushed and the screen is cracked down the left side",
  createdAt: new Date(Date.now() - 3 * DAY),
  caseOpenedAt: null,
};

const conflict = () =>
  Object.assign(new Error("Transaction failed due to a write conflict or a deadlock."), { code: "P2034" });

let next: jest.Mock;

beforeEach(() => {
  jest.clearAllMocks();
  // clearAllMocks empties the call log but not a mockResolvedValueOnce queue, so a case
  // that queues more answers than its code consumes hands the leftovers to the next test.
  // That is not hypothetical: the conflict case below queues a claimed read after an
  // unclaimed one, and on a handler that reads the claim once the second answer survived
  // into the next test and made a case pass in the suite that failed on its own. Reset what
  // this file seeds, then seed it, so every case sets up everything it asserts on.
  prisma.orders.findUnique.mockReset();
  prisma.order_cases.findFirst.mockReset();
  prisma.order_cases.aggregateRaw.mockReset();
  prisma.order_cases.aggregateRaw.mockResolvedValue([]);
  prisma.order_cases.findMany.mockReset();
  prisma.order_cases.findMany.mockResolvedValue([]);
  prisma.help_requests.findFirst.mockReset();
  prisma.help_requests.findUnique.mockReset();
  prisma.$transaction.mockReset();
  tx.help_requests.updateMany.mockReset();
  tx.orders.updateMany.mockReset();
  tx.order_cases.create.mockReset();
  tx.case_events.create.mockReset();
  next = jest.fn();
  prisma.orders.findUnique.mockResolvedValue({ ...order });
  prisma.order_cases.findFirst.mockResolvedValue(null);
  prisma.help_requests.findFirst.mockResolvedValue({ ...helpRequest });
  prisma.help_requests.findUnique.mockResolvedValue({ ...helpRequest });
  tx.help_requests.updateMany.mockResolvedValue({ count: 1 });
  tx.orders.updateMany.mockResolvedValue({ count: 1 });
  // The row the create hands back carries the column the 201 must not send: without it on the
  // fixture, an assertion that the body lacks refundCloseReason passes with the strip deleted too.
  tx.order_cases.create.mockResolvedValue({
    id: "case-1",
    unlockReason: "seller_window_elapsed",
    refundCloseReason: "chargeback_closed_without_payout",
  });
  tx.case_events.create.mockResolvedValue({ id: "event-1" });
  prisma.$transaction.mockImplementation(async (fn: any) => fn(asTransactionHandle(tx)));
});

it("refuses a second case when the order's only case was closed", async () => {
  // The other half of the pair both handlers read: a closed case ends the question as a decided
  // one does, so the open route has to answer `case_already_decided` rather than opening a second
  // case over it. The mock answers only when the where asks for `closed`, which is what makes the
  // shared list's contents visible to this path as well as to the read path.
  prisma.order_cases.findFirst.mockImplementation(async ({ where }: any) => {
    const statuses: string[] = where?.status?.in ?? [];
    return statuses.includes("closed")
      ? { id: "case-1", status: "closed", decidedAt: new Date("2026-12-01T00:00:00Z") }
      : null;
  });

  const res = makeRes();
  await openCase({ body: { orderId: "order-1", photos: [{ fileId: "f1", path: "/case_photos/p1.webp" }] }, user: { id: "buyer-1" } } as any, res, next);

  expect(res.status).toHaveBeenCalledWith(409);
  expect(JSON.stringify(res.json.mock.calls[0]?.[0] ?? {})).toContain("already has a case that was decided");
  expect(tx.order_cases.create).not.toHaveBeenCalled();
});

it("opens the case and claims the request with it", async () => {
  const res = makeRes();
  await openCase({ body: { orderId: "order-1", photos: [{ fileId: "f1", path: "/case_photos/p1.webp" }] }, user: { id: "buyer-1" } } as any, res, next);

  expect(next).not.toHaveBeenCalled();
  expect(res.status).toHaveBeenCalledWith(201);
  // Row 2299: the created case is a whole row off the same table, so the column has to be
  // stripped here as it is on the other three returns. MUTATION: delete
  // `case: withoutCloseReason(created)` back to `case: created` in
  // apps/order-service/src/controllers/order/cases.ts (the 201 return, `:1134` at the head this
  // was filed against) and this assertion must fail; it fails only because the fixture above
  // carries the field.
  expect(res.json.mock.calls[0][0].case).not.toHaveProperty("refundCloseReason");
  // The claim and the case row both go through the transaction client.
  expect(tx.help_requests.updateMany).toHaveBeenCalledTimes(1);
  expect(tx.order_cases.create).toHaveBeenCalledTimes(1);
  // The owner is written by the same create, so the row cannot exist without one.
  // Delete the ownerAdminId line from the create and this assertion fails; make the
  // pick read prisma.users instead of tx.users and it fails too, because the pick
  // throws, the catch answers null, and the case opens unowned.
  expect(tx.order_cases.create).toHaveBeenCalledWith({
    data: expect.objectContaining({ ownerAdminId: "admin-1" }),
  });
  // And the outer client writes none of it: with any of these moved out of the
  // callback, the line below it fails.
  expect(prisma.help_requests.updateMany).not.toHaveBeenCalled();
  expect(prisma.order_cases.create).not.toHaveBeenCalled();
  expect(prisma.case_events.create).not.toHaveBeenCalled();
  // The pool is read through the transaction client too. Asserted by name rather
  // than inferred from the outer fake lacking users.findMany: with the pick moved
  // onto prisma, this read is the thing that changed.
  expect((tx as any).users.findMany).toHaveBeenCalledTimes(1);
  expect(prisma.users.findMany).not.toHaveBeenCalled();
  // The freeze is inside the same transaction, so an open case cannot exist
  // without the order marked.
  expect(setFundsFrozen).toHaveBeenCalledTimes(1);
  expect(setFundsFrozen).toHaveBeenCalledWith(expect.objectContaining({ tx }));
});

it("claims on caseOpenedAt alone, so an answer does not stop the buyer opening a case", async () => {
  // The seller answered and the buyer opens a case anyway: allowed, and it has to
  // stay allowed. Only the case flag is a condition here.
  prisma.help_requests.findFirst.mockResolvedValue({ ...helpRequest, sellerFirstReplyAt: new Date() });

  const res = makeRes();
  await openCase({ body: { orderId: "order-1", photos: [{ fileId: "f1", path: "/case_photos/p1.webp" }] }, user: { id: "buyer-1" } } as any, res, next);

  const where = tx.help_requests.updateMany.mock.calls[0][0].where;
  expect(JSON.stringify(where)).toContain("caseOpenedAt");
  expect(JSON.stringify(where)).not.toContain("sellerFirstReplyAt");
  expect(res.status).toHaveBeenCalledWith(201);
});

it("refuses the open when another open claimed the request while this one was reading it", async () => {
  // The read above saw an unclaimed request; by the time the transaction runs,
  // the other open has committed the flag. This is the interleaving the
  // unconditional write could not see: it wrote the flag again and went on to
  // create a case row.
  tx.help_requests.updateMany.mockResolvedValue({ count: 0 });

  const res = makeRes();
  await openCase({ body: { orderId: "order-1", photos: [{ fileId: "f1", path: "/case_photos/p1.webp" }] }, user: { id: "buyer-1" } } as any, res, next);

  expect(next).not.toHaveBeenCalled();
  expect(res.status).toHaveBeenCalledWith(409);
  // Nothing was created and nothing was frozen: the loser leaves no trace.
  expect(tx.order_cases.create).not.toHaveBeenCalled();
  expect(tx.case_events.create).not.toHaveBeenCalled();
  expect(setFundsFrozen).not.toHaveBeenCalled();
});

it("retries once when the seller's answer wrote the request at the same moment", async () => {
  // Both writers touch one document, so Mongo aborts one of them as a write
  // conflict. The answer wrote a different field, so the claim is still free:
  // the case opens, which is the order the buyer's own sequence would give.
  prisma.$transaction
    .mockRejectedValueOnce(conflict())
    .mockImplementationOnce(async (fn: any) => fn(tx));

  const res = makeRes();
  await openCase({ body: { orderId: "order-1", photos: [{ fileId: "f1", path: "/case_photos/p1.webp" }] }, user: { id: "buyer-1" } } as any, res, next);

  expect(next).not.toHaveBeenCalled();
  expect(res.status).toHaveBeenCalledWith(201);
  expect(prisma.$transaction).toHaveBeenCalledTimes(2);
  // One case row, written by the attempt that committed.
  expect(tx.order_cases.create).toHaveBeenCalledTimes(1);
});

it("answers 409 when the retry conflicts too and the request is now claimed", async () => {
  prisma.$transaction.mockRejectedValue(conflict());
  prisma.help_requests.findUnique.mockResolvedValue({ ...helpRequest, caseOpenedAt: new Date() });

  const res = makeRes();
  await openCase({ body: { orderId: "order-1", photos: [{ fileId: "f1", path: "/case_photos/p1.webp" }] }, user: { id: "buyer-1" } } as any, res, next);

  expect(next).not.toHaveBeenCalled();
  expect(res.status).toHaveBeenCalledWith(409);
  expect(tx.order_cases.create).not.toHaveBeenCalled();
});

it("answers 409 when the winner's commit lands while the loser is still reading", async () => {
  // The interleaving the verifier drove on the running stack: two opens collide on the
  // claim, both of this request's attempts conflict, and the loser's first read happens
  // before the winner commits - so it sees the request unclaimed. A single read rethrew
  // from here and the buyer got a 500 for a request whose case existed a few milliseconds
  // later. The loser now waits for the commit, the way the seller's answer does on the
  // same document.
  prisma.$transaction.mockRejectedValue(conflict());
  prisma.help_requests.findUnique
    .mockResolvedValueOnce({ ...helpRequest })
    .mockResolvedValueOnce({ ...helpRequest, caseOpenedAt: new Date() });

  const res = makeRes();
  await openCase({ body: { orderId: "order-1", photos: [{ fileId: "f1", path: "/case_photos/p1.webp" }] }, user: { id: "buyer-1" } } as any, res, next);

  expect(next).not.toHaveBeenCalled();
  expect(res.status).toHaveBeenCalledWith(409);
  // Two reads, not one: the wait is what answers this, not luck about timing.
  expect(prisma.help_requests.findUnique).toHaveBeenCalledTimes(2);
  expect(tx.order_cases.create).not.toHaveBeenCalled();
});

it("gives the uploaded photos back when the request carries no order at all", async () => {
  // The order check used to sit above the line that records what this request uploaded, so
  // a body with photos and no order refused with the files already stored and nothing to
  // give back. The check moved below the assignment for exactly this case.
  const remove = deleteCasePhoto as jest.Mock;
  remove.mockClear();
  const res = makeRes();

  await openCase({ body: { photos: [{ fileId: "f1", path: "/case_photos/p1.webp" }] }, user: { id: "buyer-1" } } as any, res, next);

  expect(res.status).toHaveBeenCalledWith(400);
  expect(remove).toHaveBeenCalledWith("f1");
});

it("answers 409 when the winner claimed the order through the buyer's other ask", async () => {
  // Two asks on one order, one open each. The winner claims the order and its own
  // request; this request is never claimed, and the loser's answer is still the buyer's
  // answer - a case is open on the order - rather than a 500. The two nulls are the
  // eligibility reads above the transaction, so the case row appears only where the
  // conflict path asks for it.
  prisma.$transaction.mockRejectedValue(conflict());
  prisma.help_requests.findUnique.mockResolvedValue({ ...helpRequest });
  // Keyed on the query rather than on call order, so the test does not depend on what ran
  // before it: the first read that asks "is a case open on this order" is the eligibility
  // read and must answer none, the next one is the conflict path and finds the winner.
  let openReads = 0;
  prisma.order_cases.findFirst.mockImplementation(async (args: any) => {
    // This request never landed: the winner is the buyer's OTHER ask, so the read keyed on
    // this request's helpRequestId finds nothing and the one keyed on the order finds it.
    if (args?.where?.helpRequestId) return null;
    const statuses: string[] = args?.where?.status?.in ?? [];
    if (statuses.includes("decided") || statuses.includes("closed")) return null;
    openReads += 1;
    return openReads === 1
      ? null
      : {
          id: "case-winner",
          orderId: "order-1",
          status: "awaiting_seller",
          helpRequestId: "help-other-ask",
          openedAt: new Date("2026-12-10T09:00:00Z"),
        };
  });

  const remove = deleteCasePhoto as jest.Mock;
  remove.mockClear();
  const res = makeRes();
  await openCase({ body: { orderId: "order-1", photos: [{ fileId: "f1", path: "/case_photos/p1.webp" }] }, user: { id: "buyer-1" } } as any, res, next);
  expect(next).not.toHaveBeenCalled();
  expect(res.status).toHaveBeenCalledWith(409);
  // The sentence names the case that is open and says plainly that this request's photos
  // were not attached to it, because the alternative - handing back a case from a different
  // ask - tells the buyer their case was filed when it was not.
  const message = String(res.json.mock.calls[0][0].message);
  expect(message).toContain("already has a case open");
  expect(message).toContain("opened on 2026-12-10");
  expect(message).toContain("were not attached to it");
  expect(remove).toHaveBeenCalledWith("f1");
  // The read this test is about, not the eligibility read above it: only the conflict
  // path asks for the order's cases oldest-first.
  expect(prisma.order_cases.findFirst).toHaveBeenCalledWith(
    expect.objectContaining({ orderBy: { openedAt: "asc" } }),
  );
});

it("opens on the extra attempt when the conflicts left nothing visible", async () => {
  // Two conflicts and neither a case for this request nor an open case on the order: the winner
  // rolled back, so the request is free and the third attempt is the one that opens it. Safe
  // rather than lucky - a winner that had committed would have made the claim match nothing
  // (cases.ts:926), and a winner still in flight would conflict on the same document again.
  let attempts = 0;
  prisma.$transaction.mockImplementation(async (fn: any) => {
    attempts += 1;
    if (attempts <= 2) throw conflict();
    return fn(asTransactionHandle(tx));
  });
  const res = makeRes();

  await openCase({ body: { orderId: "order-1", photos: [{ fileId: "f1", path: "/case_photos/p1.webp" }] }, user: { id: "buyer-1" } } as any, res, next);

  expect(res.status).toHaveBeenCalledWith(201);
  expect(prisma.$transaction).toHaveBeenCalledTimes(3);
});

it("answers that nothing was filed when a conflict leaves no case visible, instead of a 500", async () => {
  // Every attempt conflicts and neither a case for this request nor an open case on the order
  // is visible: the winner rolled back or has not committed. What is known is only that this
  // request filed nothing, so that is all the sentence says - and nothing about the photos,
  // because on this branch nobody can say whether the other attempt attached them or rolled back.
  prisma.$transaction.mockRejectedValue(conflict());
  prisma.help_requests.findUnique.mockResolvedValue({ ...helpRequest });

  const res = makeRes();
  await openCase({ body: { orderId: "order-1", photos: [{ fileId: "f1", path: "/case_photos/p1.webp" }] }, user: { id: "buyer-1" } } as any, res, next);

  expect(next).not.toHaveBeenCalled();
  expect(res.status).toHaveBeenCalledWith(409);
  const message = String(res.json.mock.calls[0][0].message);
  // The whole sentence, and it names nothing of ours: the buyer is told the order changed under
  // them, that their report filed nothing, and to send it again.
  expect(message).toBe(
    "Something else changed this order while your report was on its way, so the report was not filed and nothing was changed. Send it again, and add the photos again if you attached any.",
  );
  // The photos half, and why it is unconditional: this branch is reached only when neither a
  // case nor a claim is visible, so adding them again is right whether the other attempt's
  // uploads were discarded or left in storage. This case used to assert the message said
  // nothing about the photos at all; silence would send the buyer to resend without the
  // evidence, so it now pins the clause instead.
  expect(message).toContain("add the photos again if you attached any");
});

describe("one order, two asks", () => {
  // The request flag covers one ask. helpRequestId is unique per case, so a buyer
  // with two asks has two requests, and the only thing that can stop the second
  // case is the order - which is what the order's frozen mark now claims.

  it("claims the order, so the second ask's case cannot be created", async () => {
    // The interleaving: this open read "no open case" before the other committed,
    // and by the time it writes, the order's frozen mark is taken.
    tx.orders.updateMany.mockResolvedValue({ count: 0 });
    // The mark belongs to the other ask's case, so there is an open case to name once the
    // eligibility reads above the transaction have answered "none".
    let openReads = 0;
    prisma.order_cases.findFirst.mockImplementation(async (args: any) => {
      if (args?.where?.helpRequestId) return null;
      // The eligibility read for a decided case answers none: this order has an OPEN case, which
      // is the fact the test is about, and a decided one would refuse the open before the claim.
      const statuses: string[] = args?.where?.status?.in ?? [];
      if (statuses.includes("decided") || statuses.includes("closed")) return null;
      openReads += 1;
      return openReads === 1
        ? null
        : {
            id: "case-other-ask",
            orderId: "order-1",
            status: "awaiting_seller",
            helpRequestId: "help-other-ask",
            openedAt: new Date("2026-12-10T09:00:00Z"),
          };
    });
    const res = makeRes();

    await openCase({ user: { id: "buyer-1" }, body: { orderId: "order-1", photos: [{ fileId: "f1", path: "/case_photos/p1.webp" }] } } as any, res, next);

    expect(res.status).toHaveBeenCalledWith(409);
    expect(res.json.mock.calls[0][0].message).toContain("already has a case open");
    // Nothing of the second case stands.
    expect(tx.order_cases.create).not.toHaveBeenCalled();
    expect(setFundsFrozen).not.toHaveBeenCalled();
  });

  it("claims the order with the condition that it holds no frozen mark", async () => {
    const res = makeRes();

    await openCase({ user: { id: "buyer-1" }, body: { orderId: "order-1", photos: [{ fileId: "f1", path: "/case_photos/p1.webp" }] } } as any, res, next);

    expect(res.status).toHaveBeenCalledWith(201);
    expect(tx.orders.updateMany).toHaveBeenCalledWith({
      // The mark, and the two states the eligibility read refused asked again as
      // conditions on the write (row 1470): an order a cancel claimed in between is
      // one a case may not open on.
      where: {
        id: "order-1",
        AND: [
          { OR: [{ fundsFrozenAt: null }, { fundsFrozenAt: { isSet: false } }] },
          { status: { not: "Cancelled" } },
          {
            OR: [
              { refundStatus: null },
              { refundStatus: { isSet: false } },
              { refundStatus: { not: "pending" } },
            ],
          },
        ],
      },
      data: { fundsFrozenAt: expect.any(Date)      },
    });
  });
});

  // The order's one-open-case index is the claim the code cannot make for itself, and
  // a refused create is not a failure: the case that won is open on this order and is
  // this buyer's. The route answers with it, in the shape a first open gets, instead of
  // an error over a case they already have. This is the refusal the index produces,
  // raised here as Prisma raises it; the index itself is proved against a real server
  // in tests/integration/open-case-index-live.spec.ts.
  it("answers with the case that won when the order's open-case index refuses the create", async () => {
    // The case that won is THIS request's: helpRequestId is what tells a retry of one request
    // from a different ask meeting an open case, so the fixture carries it.
    const won = {
      id: "case-won",
      orderId: "order-1",
      status: "awaiting_seller",
      helpRequestId: helpRequest.id,
      refundCloseReason: "chargeback_closed_without_payout",
    };
    tx.order_cases.create.mockRejectedValue(Object.assign(new Error("E11000 duplicate key"), { code: "P2002" }));
    // The route reads this table for eligibility before it opens, and every one of those
    // reads has to answer "no open case" or the route never reaches the create. Only the
    // re-read after the refusal answers with the case that won, so the mock keys on the
    // refused create rather than on the where.
    prisma.order_cases.findFirst.mockImplementation(async () =>
      tx.order_cases.create.mock.calls.length > 0 ? won : null,
    );
    const res = makeRes();

    await openCase({ user: { id: "buyer-1" }, body: { orderId: "order-1", photos: [{ fileId: "f1", path: "/case_photos/p1.webp" }] } } as any, res, next);

    expect(res.status).toHaveBeenCalledWith(200);
    // The row's close reason is not this route's to send: only the seller's order detail reads
    // it, and only behind the order's own loss check.
    // The row the route hands back, minus the close reason it keeps to itself. helpRequestId
    // travels with it because the row carries it and this route does not strip it; the field is
    // what made this the buyer's own case rather than another ask's.
    expect(res.json.mock.calls[0][0].case).toEqual({
      id: "case-won",
      orderId: "order-1",
      status: "awaiting_seller",
      helpRequestId: helpRequest.id,
    });
    // The lookup is the ask's own case: this request landed, and that is what the buyer is
    // handed back.
    expect(prisma.order_cases.findFirst.mock.calls.at(-1)[0].where).toEqual({
      helpRequestId: helpRequest.id,
    });
    // And the order was still asked, so the helper can tell a request's own case from another
    // ask's: the read exists whether or not it answers.
    expect(
      prisma.order_cases.findFirst.mock.calls.some((call: any[]) =>
        JSON.stringify(call[0]?.where?.status ?? null).includes("awaiting_seller"),
      ),
    ).toBe(true);
  });

  it("gives the uploaded photos back when the refused create answers with the winner's case", async () => {
    const won = { id: "case-won", orderId: "order-1", status: "awaiting_seller" };
    tx.order_cases.create.mockRejectedValue(Object.assign(new Error("E11000 duplicate key"), { code: "P2002" }));
    prisma.order_cases.findFirst.mockImplementation(async () =>
      tx.order_cases.create.mock.calls.length > 0 ? won : null,
    );
    const res = makeRes();
    const remove = deleteCasePhoto as jest.Mock;
    remove.mockClear();

    await openCase({ user: { id: "buyer-1" }, body: { orderId: "order-1", photos: [{ fileId: "f1", path: "/case_photos/p1.webp" }] } } as any, res, next);

    expect(res.status).toHaveBeenCalledWith(200);
    // The 200 hands back the winner's case, which carries its own photos. The bytes this
    // request uploaded belong to no row, so they go back instead of being left behind.
    expect(remove).toHaveBeenCalledWith("f1");
  });

  it("still refuses with the sentence when the refused create left no open case to return", async () => {
    tx.order_cases.create.mockRejectedValue(Object.assign(new Error("E11000 duplicate key"), { code: "P2002" }));
    prisma.order_cases.findFirst.mockResolvedValue(null);
    const remove = deleteCasePhoto as jest.Mock;
    remove.mockClear();
    const res = makeRes();

    await openCase({ user: { id: "buyer-1" }, body: { orderId: "order-1", photos: [{ fileId: "f1", path: "/case_photos/p1.webp" }] } } as any, res, next);

    expect(res.status).toHaveBeenCalledWith(409);
    expect(res.json.mock.calls[0][0].message).toContain("already has a case open");
    // Same arm, same return: the refusal leaves no case, so the photos go back here too.
    expect(remove).toHaveBeenCalledWith("f1");
  });

it("refuses the open when the case on the order is one the typed read cannot see", async () => {
  // The bug itself, in a double that can see it: the typed gate answers null because the row
  // holds a plain-string orderId and Prisma casts the filter to an ObjectId, and the
  // both-types read finds it. A buyer with a live case must not get a second one, and the
  // partial unique index does not stop that - it treats a string key and an ObjectId key as
  // different entries.
  prisma.order_cases.findFirst.mockResolvedValue(null);
  prisma.order_cases.aggregateRaw.mockResolvedValue([{ _id: { $oid: "case-string-id" } }]);
  // The status filter has to be answered, not ignored: a double that returns this row for
  // every query hands the decided arm an awaiting_seller case and refuses with "already has a
  // case that was decided", which is a different sentence from the one this case is about and
  // passes whether or not the open gate can see the row.
  prisma.order_cases.findMany.mockImplementation(async ({ where }: any) => {
    const statuses: string[] = where?.status?.in ?? [];
    const row = { id: "case-string-id", status: "awaiting_seller", openedAt: new Date(Date.now() - 2 * DAY), decidedAt: null };
    return statuses.includes(row.status) ? [row] : [];
  });

  const res = makeRes();
  await openCase({ body: { orderId: "order-1", photos: [{ fileId: "f1", path: "/case_photos/p1.webp" }] }, user: { id: "buyer-1" } } as any, res, next);

  expect(next).not.toHaveBeenCalled();
  expect(res.status).toHaveBeenCalledWith(409);
  expect(String(res.json.mock.calls[0]?.[0]?.message ?? "")).toContain("already has a case open");
  // Nothing was created over the case that exists, and nothing claimed the order.
  expect(tx.order_cases.create).not.toHaveBeenCalled();
  expect(tx.orders.updateMany).not.toHaveBeenCalled();
  // And the read that found it is the both-types one: `$in` carrying the ObjectId form and the
  // string form, which is the only filter that matches a row of either type.
  const [call] = prisma.order_cases.aggregateRaw.mock.calls[0];
  const match = call.pipeline.find((stage: any) => stage.$match);
  expect(match.$match.orderId.$in).toEqual([{ $oid: "order-1" }, "order-1"]);
});

it("refuses to open over a decided case the typed read cannot see", async () => {
  // The decided arm of the same both-types read. A row whose orderId is a plain string is
  // invisible to the typed filter, so without the fallback this order looks free to claim
  // and the buyer's second case opens over a question already answered.
  const decided = {
    id: "case-decided-str",
    orderId: "order-1",
    status: "decided",
    openedAt: new Date("2026-12-01T09:00:00Z"),
    decidedAt: new Date("2026-12-05T09:00:00Z"),
  };
  prisma.order_cases.aggregateRaw.mockResolvedValue([{ _id: { $oid: "case-decided-str" } }]);
  prisma.order_cases.findMany.mockImplementation(async (args: any) => {
    const statuses: string[] = args?.where?.status?.in ?? [];
    return statuses.includes("decided") ? [decided] : [];
  });

  const res = makeRes();
  await openCase({ body: { orderId: "order-1", photos: [{ fileId: "f1", path: "/case_photos/p1.webp" }] }, user: { id: "buyer-1" } } as any, res, next);

  expect(res.status).toHaveBeenCalledWith(409);
  expect(String(res.json.mock.calls[0][0].message)).toContain("a case that was decided");
  expect(tx.order_cases.create).not.toHaveBeenCalled();
});

it("refuses the open when a case appeared between the gate and the transaction", async () => {
  // The claim's own read, inside the transaction, has to ask in both types too: the gate ran
  // before another open committed, so every typed read here answers nothing while the order
  // holds a case whose orderId is a string. Only the fallback can answer, and if it does not
  // this attempt creates a second case on an order that already has one.
  prisma.order_cases.aggregateRaw
    .mockResolvedValueOnce([]) // the gate's open read: nothing yet
    .mockResolvedValueOnce([]) // the gate's decided read
    .mockResolvedValue([{ _id: { $oid: "case-appeared" } }]); // the claim's read
  prisma.order_cases.findMany.mockImplementation(async (args: any) => {
    const statuses: string[] = args?.where?.status?.in ?? [];
    return statuses.includes("awaiting_seller")
      ? [{ id: "case-appeared", orderId: "order-1", status: "awaiting_seller", openedAt: new Date("2026-12-10T09:00:00Z") }]
      : [];
  });
  // The claim itself matches nothing, which is the whole reason this arm runs: the other
  // attempt took the request's flag (or the order's mark) first.
  tx.help_requests.updateMany.mockResolvedValue({ count: 0 });
  const remove = deleteCasePhoto as jest.Mock;
  remove.mockClear();
  const res = makeRes();

  await openCase({ body: { orderId: "order-1", photos: [{ fileId: "f1", path: "/case_photos/p1.webp" }] }, user: { id: "buyer-1" } } as any, res, next);

  expect(res.status).toHaveBeenCalledWith(409);
  expect(String(res.json.mock.calls[0][0].message)).toContain("already has a case open");
  expect(tx.order_cases.create).not.toHaveBeenCalled();
  expect(remove).toHaveBeenCalledWith("f1");
});
