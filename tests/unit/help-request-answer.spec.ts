// Row 484: the seller's answer to a help request.
//
// Zeyad's decision: the answer lands in the buyer and seller's existing chat as a
// system line, visible to both sides, with no separate case thread. Declining is
// an answer too, and either answer stamps sellerFirstReplyAt, which is what the
// case windows read. The message model had no way to say "the platform wrote
// this" - the inbox draws anything that is not your own role as the other
// person's bubble - so the line carries kind "system" and senderType "system"
// with the seller's id, and both inboxes render it as a line.
import { asTransactionHandle } from "../helpers/interactive-transaction-fixture";

const prisma: any = {
  // Both writes go through one transaction, so the mock runs the callback with
  // itself as the client.
  shops: { findUnique: jest.fn() },
  help_requests: {
    findUnique: jest.fn(),
    findMany: jest.fn(),
    // The list pages, so it counts as well as reads: the total is the only thing
    // that tells a seller the page is not the whole queue (row 494).
    count: jest.fn(),
    updateMany: jest.fn(),
  },
  orders: { findMany: jest.fn(), findUnique: jest.fn(async () => ({ orderNumber: "ORD-1045" })) },
  conversationGroup: { findFirst: jest.fn(), create: jest.fn() },
  participant: { createMany: jest.fn(), deleteMany: jest.fn() },
  message: { create: jest.fn() },
  notifications: { create: jest.fn() },
  // The answer can move an open case back to a person, so the case tables are
  // part of this transaction too.
  order_cases: {
    aggregateRaw: jest.fn(async (args: any) => waitingCasesAggregateRaw(caseRows)(args)),
    findFirst: jest.fn(),
    updateMany: jest.fn(),
  },
  case_events: { create: jest.fn() },
};
// Wired through the shared double: the callback is handed the double's tx client, so a
// write the product code makes on the root client while that transaction is open is
// recorded and refused instead of landing in the same fake and looking like a write
// inside the transaction.
//
// The tx fixture carries its own `aggregateRaw`, and that is the point of it: the gate reads
// before the transaction opens, on the module client, and the hand-back reads inside it, on
// `tx`. Two reads at two moments - not one snapshot - so the spec has to be able to tell them
// apart. A double that answered both from one mock would let a hand-back that read the root
// client pass, and that read would be outside the transaction its write lands in.
const txAggregateRaw = jest.fn(async (args: any) => waitingCasesAggregateRaw(caseRows)(args));
const double = require("../helpers/transaction-double").transactionDouble(prisma, {
  tx: { ...prisma, order_cases: { ...prisma.order_cases, aggregateRaw: txAggregateRaw } },
});
(globalThis as any).__double = double;
prisma.$transaction = jest.fn(double.$transaction);


jest.mock("@packages/libs/prisma", () => ({ __esModule: true, default: double.root }));

const mockLoggerError = jest.fn();
// No Redis in this spec: the answer announces itself through the unseen counter
// and the live bus, and the real client dials 127.0.0.1:6379. With nothing
// listening, every call waits out the client's 5000 ms command timeout, which is
// also jest's per-test timeout, so the spec passes only on a machine that happens
// to run a Redis. The client is replaced here so it never runs one.
jest.mock("@packages/libs/redis", () => ({
  __esModule: true,
  default: {
    get: jest.fn(async () => null),
    set: jest.fn(async () => "OK"),
    del: jest.fn(async () => 1),
    sadd: jest.fn(async () => 1),
    srem: jest.fn(async () => 1),
    scard: jest.fn(async () => 0),
    expire: jest.fn(async () => 1),
    publish: jest.fn(async () => 1),
  },
}));
jest.mock("@packages/libs/logs/structured-logger", () => ({
  createLogger: () => ({
    info: jest.fn(),
    warning: jest.fn(),
    error: (...args: any[]) => mockLoggerError(...args),
    success: jest.fn(),
    debug: jest.fn(),
  }),
}));

import {
  answerHelpRequest,
  listSellerHelpRequests,
} from "../../apps/order-service/src/controllers/order/cases";
import { waitingCasesAggregateRaw, type CaseRowFixture } from "./helpers/order-case-rows-double";

// The rows the case reads answer with. The waiting read asks the raw pipeline one bounded
// question - both id columns in both types, this shop, awaiting_seller, no decision stamp, at
// most two candidates - so the fake answers that pipeline rather than a `findMany` call: a fake
// that answered every query would keep these cases green whatever the reader asked, which is
// the failure order-case-rows-double.ts exists to stop.
let caseRows: CaseRowFixture[] = [];

const makeRes = () => {
  const res: any = {};
  res.status = jest.fn().mockReturnValue(res);
  res.json = jest.fn().mockReturnValue(res);
  return res;
};

const sellerReq = (over: Record<string, any> = {}) => ({
  seller: { id: "seller-1" },
  params: { id: "req-1" },
  body: { answer: "accept" },
  ...over,
});

const helpRequest = {
  id: "req-1",
  orderId: "65f1a2b3c4d5e6f7a8b9c0d1",
  userId: "buyer-1",
  shopId: "shop-1",
  type: "damaged",
  message: "The screen is cracked.",
  createdAt: new Date("2026-12-06T10:00:00.000Z"),
  caseUnlockedAt: new Date("2026-12-08T10:00:00.000Z"),
};

// A waiting case, as the row actually is: it carries the order and the shop, and it carries no
// helpRequestId at all - which is why the gate and the hand-back match on the order rather than
// on the request. `orderId` is the ObjectId form here, the one a typed filter can see; a case
// passes the plain-string form when the type is the thing under test.
// Real ObjectId strings: the read hands its ids to a typed `where: { id }`.
const CASE_A = "65f1a2b3c4d5e6f7a8b9c0e1";
const CASE_B = "65f1a2b3c4d5e6f7a8b9c0e2";

const waitingCase = (over: Partial<CaseRowFixture> = {}): CaseRowFixture => ({
  id: CASE_A,
  orderId: { $oid: helpRequest.orderId },
  shopId: "shop-1",
  status: "awaiting_seller",
  ...over,
});

let next: jest.Mock;

beforeEach(() => {
  jest.clearAllMocks();
  next = jest.fn();
  prisma.shops.findUnique.mockResolvedValue({ id: "shop-1", sellerId: "seller-1" });
  prisma.help_requests.findUnique.mockResolvedValue(helpRequest);
  prisma.help_requests.updateMany.mockResolvedValue({ count: 1 });
  prisma.help_requests.count.mockResolvedValue(1);
  prisma.orders.findMany.mockResolvedValue([]);
  // The number the answer line names the order by: the buyer's page prints it and search
  // resolves it, where the hex fragment matches nothing.
  prisma.orders.findUnique.mockResolvedValue({ orderNumber: "ORD-1045" });
  prisma.conversationGroup.findFirst.mockResolvedValue({ id: "conv-1" });
  prisma.message.create.mockResolvedValue({ id: "msg-1" });
  prisma.notifications.create.mockResolvedValue({ id: "note-1" });
  // No case unless a test asks for one.
  prisma.order_cases.findFirst.mockResolvedValue(null);
  caseRows = [];
  prisma.order_cases.updateMany.mockResolvedValue({ count: 1 });
  prisma.case_events.create.mockResolvedValue({ id: "event-1" });
  prisma.$transaction.mockImplementation((globalThis as any).__double.$transaction);
});

it("writes an accept as a system line in the pair's chat and stamps the answer", async () => {
  const res = makeRes();
  await answerHelpRequest(sellerReq(), res, next);

  expect(next).not.toHaveBeenCalled();
  const written = prisma.message.create.mock.calls[0][0].data;
  expect(written.conversationId).toBe("conv-1");
  expect(written.kind).toBe("system");
  expect(written.senderType).toBe("system");
  // Nobody's id: attributed to the seller, the line would read to the buyer as
  // something the seller said in their own words.
  expect(written.senderId).toBe("000000000000000000000000");
  expect(written.senderId).not.toBe("seller-1");
  // One string read by both sides, so it names the seller rather than saying "you".
  expect(written.content).toContain("The seller agreed to help");
  // The number, not the fragment: this line is a sentence the buyer may paste back into
  // search, and the fragment matches nothing there.
  expect(written.content).toContain("ORD-1045");
  expect(written.content).not.toContain("#B9C0D1");
  expect(written.content).toContain("it arrived damaged");

  // The stamp is the claim the answer was written under, and what the case
  // windows read.
  expect(prisma.help_requests.updateMany).toHaveBeenCalledTimes(1);
  expect(prisma.help_requests.updateMany.mock.calls[0][0].data.sellerFirstReplyAt).toBeInstanceOf(Date);

  const notice = prisma.notifications.create.mock.calls[0][0].data;
  expect(notice.receiverId).toBe("buyer-1");
  expect(notice.creatorId).toBe("seller-1");
  // The link goes to the conversation the line was written in, which is where a
  // reply goes - not to the order.
  expect(notice.redirect_link).toBe("/inbox?conversationId=conv-1");

  expect(res.status).toHaveBeenCalledWith(200);
  expect(res.json.mock.calls[0][0]).toMatchObject({ answered: "accept", conversationId: "conv-1" });
});

it("writes a decline as its own line: silence is not an answer", async () => {
  const res = makeRes();
  await answerHelpRequest(sellerReq({ body: { answer: "decline" } }), res, next);

  const written = prisma.message.create.mock.calls[0][0].data;
  expect(written.kind).toBe("system");
  expect(written.content).toContain("The seller declined to help");
  // The number, not the fragment: this line is a sentence the buyer may paste back into
  // search, and the fragment matches nothing there.
  expect(written.content).toContain("ORD-1045");
  expect(written.content).not.toContain("#B9C0D1");
  // Declining stamps too: an answered request and an ignored one are different.
  expect(prisma.help_requests.updateMany).toHaveBeenCalledTimes(1);
  expect(prisma.help_requests.updateMany.mock.calls[0][0].data.sellerFirstReplyAt).toBeInstanceOf(Date);
});

it("refuses anything that is not accept or decline", async () => {
  const res = makeRes();
  await answerHelpRequest(sellerReq({ body: { answer: "maybe" } }), res, next);

  expect(prisma.message.create).not.toHaveBeenCalled();
  expect(res.status).toHaveBeenCalledWith(400);
});

it("answers someone else's request as missing, and writes nothing", async () => {
  prisma.help_requests.findUnique.mockResolvedValue({ ...helpRequest, shopId: "other-shop" });

  const res = makeRes();
  await answerHelpRequest(sellerReq(), res, next);

  expect(prisma.message.create).not.toHaveBeenCalled();
  expect(prisma.help_requests.updateMany).not.toHaveBeenCalled();
  expect(res.status).toHaveBeenCalledWith(404);
});

it("does not answer a request twice: the claim is what makes one line", async () => {
  // Another click, or another tab, already took the claim.
  prisma.help_requests.updateMany.mockResolvedValue({ count: 0 });
  prisma.help_requests.findUnique.mockResolvedValue({ ...helpRequest, sellerFirstReplyAt: new Date() });

  const res = makeRes();
  await answerHelpRequest(sellerReq(), res, next);

  expect(prisma.message.create).not.toHaveBeenCalled();
  expect(res.status).toHaveBeenCalledWith(409);
});

it("answers a request whose buyer has opened a case, and hands the case back to a person", async () => {
  // The case was waiting on this answer. Refusing it here made the one person who
  // could end the wait the one person who could not answer - and the sweep then
  // called them silent 48 hours later.
  prisma.help_requests.findUnique.mockResolvedValue({ ...helpRequest, caseOpenedAt: new Date() });
  caseRows = [waitingCase()];

  const res = makeRes();
  await answerHelpRequest(sellerReq(), res, next);

  expect(next).not.toHaveBeenCalled();
  expect(res.status).toHaveBeenCalledWith(200);
  expect(prisma.message.create).toHaveBeenCalledTimes(1);

  // The claim no longer excludes a request with a case on it.
  const claimWhere = prisma.help_requests.updateMany.mock.calls[0][0].where;
  expect(JSON.stringify(claimWhere)).not.toContain("caseOpenedAt");

  // And the case leaves awaiting_seller, conditioned on the field it sets.
  const move = prisma.order_cases.updateMany.mock.calls[0][0];
  expect(move.where).toEqual({ id: CASE_A, status: "awaiting_seller", AND: [expect.anything()] });
  // sellerAnsweredAt is the marker the sweep's second pass reads, and the answer
  // clears the round's escalation stamp as it writes it: a case whose clock ran out
  // was handed to an admin already, and the answer is the case coming back. Without
  // the clear, the hand-off below and the sweep's second pass both test for an
  // unstamped case, so the answer would reach nobody.
  expect(move.data).toEqual({
    status: "open",
    sellerAnsweredAt: expect.any(Date),
    escalatedAt: null,
    escalatedReason: null,
  });
  const event = prisma.case_events.create.mock.calls[0][0].data;
  expect(event).toMatchObject({
    caseId: CASE_A,
    kind: "seller_answered",
    actorType: "seller",
    actorId: "seller-1",
    fromStatus: "awaiting_seller",
    toStatus: "open",
  });
});

it("hands back the order's case when the seller answers a request the case does not hang off", async () => {
  // A buyer can ask twice, and the case hangs off the newest ask. Matching on
  // helpRequestId found nothing here, so the answer landed and the case stayed at
  // awaiting_seller - the page went on telling the buyer the seller had written and
  // not decided, while the seller had answered. The case belongs to the order's
  // conversation, not to one request.
  prisma.help_requests.findUnique.mockResolvedValue({ ...helpRequest, id: "req-older", caseOpenedAt: new Date() });
  prisma.order_cases.findFirst.mockResolvedValue(null);
  // The one waiting case, and it carries no helpRequestId at all, which is the whole point of
  // the match below. A fake that handed the case back regardless of the query would keep this
  // test green with the hand-back keyed on a helpRequestId nothing matches, so the fake answers
  // the pipeline it is sent.
  caseRows = [waitingCase()];

  const res = makeRes();
  await answerHelpRequest(sellerReq({ params: { id: "req-older" } }), res, next);

  expect(next).not.toHaveBeenCalled();
  expect(res.status).toHaveBeenCalledWith(200);
  // The gate and the hand-back ask the same bounded question - both id columns in both types,
  // this shop, awaiting_seller, no decision stamp, at most two candidates, ids only - but on
  // different clients: the gate on the module client before the transaction opens, the hand-back
  // on `tx` inside it, and the second is the one the write depends on. Asserting only the gate
  // left the hand-back unpinned: it could be keyed on anything, or read the root client, and
  // this test still passed.
  const bothTypes = { $in: [{ $oid: helpRequest.orderId }, helpRequest.orderId] };
  const bothShopTypes = { $in: [{ $oid: "shop-1" }, "shop-1"] };
  expect(prisma.order_cases.aggregateRaw).toHaveBeenCalledTimes(1);
  expect(txAggregateRaw).toHaveBeenCalledTimes(1);
  for (const call of [...prisma.order_cases.aggregateRaw.mock.calls, ...txAggregateRaw.mock.calls]) {
    expect(call[0].pipeline[0]).toEqual({
      $match: { orderId: bothTypes, shopId: bothShopTypes, status: "awaiting_seller", decidedAt: null },
    });
    expect(call[0].pipeline[2]).toEqual({ $limit: 2 });
    expect(call[0].pipeline[3]).toEqual({ $project: { _id: 1 } });
  }
  expect(prisma.order_cases.updateMany.mock.calls[0][0].where.id).toBe(CASE_A);
  expect(prisma.order_cases.updateMany.mock.calls[0][0].data).toMatchObject({
    status: "open",
    sellerAnsweredAt: expect.any(Date),
  });
});

it("fails closed when the order somehow has more than one waiting case", async () => {
  // At most one case on an order is open or awaiting_seller, which is what makes a
  // second ask impossible while one is. If that ever breaks, answering would record
  // the answer and move one of two cases, handing an admin a case the seller may not
  // have answered - so nothing is written and the seller is told why.
  prisma.help_requests.findUnique.mockResolvedValue({ ...helpRequest, caseOpenedAt: new Date() });
  prisma.order_cases.findFirst.mockResolvedValue(null);
  caseRows = [waitingCase({ id: CASE_A }), waitingCase({ id: CASE_B })];

  const res = makeRes();
  await answerHelpRequest(sellerReq(), res, next);

  expect(res.status).toHaveBeenCalledWith(409);
  expect(prisma.help_requests.updateMany).not.toHaveBeenCalled();
  expect(prisma.message.create).not.toHaveBeenCalled();
  expect(prisma.order_cases.updateMany).not.toHaveBeenCalled();
  expect(prisma.case_events.create).not.toHaveBeenCalled();
});

it("refuses an answer on a decided request only when the order has no case waiting", async () => {
  // The refusal that was there before, kept for the state it was written for. With a
  // case waiting on the order the same answer is allowed, because that answer is what
  // moves it - the two halves below differ only in whether the order has one waiting.
  caseRows = [];
  prisma.order_cases.findFirst.mockResolvedValue({ id: "case-1", status: "decided" });

  const refused = makeRes();
  await answerHelpRequest(sellerReq(), refused, next);
  expect(refused.status).toHaveBeenCalledWith(409);
  expect(prisma.message.create).not.toHaveBeenCalled();

  jest.clearAllMocks();
  next = jest.fn();
  prisma.shops.findUnique.mockResolvedValue({ id: "shop-1", sellerId: "seller-1" });
  prisma.help_requests.findUnique.mockResolvedValue({ ...helpRequest, caseOpenedAt: new Date() });
  prisma.help_requests.updateMany.mockResolvedValue({ count: 1 });
  caseRows = [waitingCase({ id: CASE_B })];
  prisma.order_cases.updateMany.mockResolvedValue({ count: 1 });
  prisma.$transaction.mockImplementation((globalThis as any).__double.$transaction);

  const allowed = makeRes();
  await answerHelpRequest(sellerReq(), allowed, next);
  expect(allowed.status).toHaveBeenCalledWith(200);
  expect(prisma.order_cases.updateMany.mock.calls[0][0].where.id).toBe(CASE_B);
});

it("writes nothing about a case when the request has none", async () => {
  const res = makeRes();
  await answerHelpRequest(sellerReq(), res, next);

  expect(res.status).toHaveBeenCalledWith(200);
  expect(prisma.order_cases.updateMany).not.toHaveBeenCalled();
  expect(prisma.case_events.create).not.toHaveBeenCalled();
});

it("leaves a case alone when another writer decided it first", async () => {
  // The move is conditioned on awaiting_seller and an undecided case, so a case
  // decided between the read and the write is not dragged back to open.
  prisma.help_requests.findUnique.mockResolvedValue({ ...helpRequest, caseOpenedAt: new Date() });
  caseRows = [waitingCase()];
  prisma.order_cases.updateMany.mockResolvedValue({ count: 0 });

  const res = makeRes();
  await answerHelpRequest(sellerReq(), res, next);

  expect(res.status).toHaveBeenCalledWith(200);
  expect(prisma.case_events.create).not.toHaveBeenCalled();
});

it("counts a waiting case whose order id is a plain string, which a typed filter cannot see", async () => {
  // `order_cases.orderId` is declared `@db.ObjectId`, so a typed filter answers "no case" about
  // a row holding a plain string - and this gate then read nothing waiting, took the branch
  // below it, and recorded an answer on the case that was waiting for exactly that answer. The
  // double keeps the two arms apart, so a plain-string row matches only the string arm the
  // reader asks for: a reader that dropped that arm would count nothing here.
  prisma.help_requests.findUnique.mockResolvedValue({ ...helpRequest, caseOpenedAt: new Date() });
  caseRows = [waitingCase({ orderId: helpRequest.orderId })];

  const res = makeRes();
  await answerHelpRequest(sellerReq(), res, next);

  expect(next).not.toHaveBeenCalled();
  expect(res.status).toHaveBeenCalledWith(200);
  expect(prisma.order_cases.aggregateRaw.mock.calls[0][0].pipeline[0]).toEqual({
    $match: {
      orderId: { $in: [{ $oid: helpRequest.orderId }, helpRequest.orderId] },
      shopId: { $in: [{ $oid: "shop-1" }, "shop-1"] },
      status: "awaiting_seller",
      decidedAt: null,
    },
  });
  expect(prisma.order_cases.updateMany.mock.calls[0][0].where.id).toBe(CASE_A);
  expect(prisma.order_cases.updateMany.mock.calls[0][0].data).toMatchObject({ status: "open" });
});

it("does not count a string-keyed case that carries a decision stamp", async () => {
  // The both-types read returns whole rows, so the conditions the typed query put in the
  // database are applied to the row here. A decision stamp on a string row has to be honoured
  // the same way: the case is not waiting, so the answer is refused rather than recorded on a
  // case somebody already decided.
  caseRows = [
    waitingCase({ orderId: helpRequest.orderId, decidedAt: new Date("2026-12-07T09:00:00.000Z") }),
  ];
  prisma.order_cases.findFirst.mockResolvedValue({ id: "case-1", status: "decided" });

  const res = makeRes();
  await answerHelpRequest(sellerReq(), res, next);

  expect(res.status).toHaveBeenCalledWith(409);
  expect(prisma.order_cases.updateMany).not.toHaveBeenCalled();
  expect(prisma.message.create).not.toHaveBeenCalled();
});

it("answers an empty result from both reads as nothing waiting, and writes no case", async () => {
  // The one shape that is a zero: a list with no rows. The gate reads none before the
  // transaction and the hand-back reads none inside it, and neither is a failure - which is why
  // the read-error cases above and below have to be separate from this one.
  prisma.help_requests.findUnique.mockResolvedValue({ ...helpRequest, caseOpenedAt: new Date() });
  caseRows = [];

  const res = makeRes();
  await answerHelpRequest(sellerReq(), res, next);

  expect(next).not.toHaveBeenCalled();
  expect(res.status).toHaveBeenCalledWith(200);
  expect(prisma.order_cases.aggregateRaw).toHaveBeenCalledTimes(1);
  expect(txAggregateRaw).toHaveBeenCalledTimes(1);
  expect(prisma.order_cases.updateMany).not.toHaveBeenCalled();
});

it("answers an error from the transaction reader instead of recording the answer", async () => {
  // The hand-back read is inside the transaction, so a reply it cannot read has to take the whole
  // answer with it: an answer recorded while the case could not be found is the state this cut
  // exists to prevent, and the second read is the one the write depends on.
  prisma.help_requests.findUnique.mockResolvedValue({ ...helpRequest, caseOpenedAt: new Date() });
  caseRows = [waitingCase()];
  txAggregateRaw.mockImplementationOnce(async () => "not a list of rows");

  const res = makeRes();
  await answerHelpRequest(sellerReq(), res, next);

  expect(next).toHaveBeenCalledTimes(1);
  expect(next.mock.calls[0][0]).toBeInstanceOf(Error);
  expect(res.status).not.toHaveBeenCalledWith(200);
  expect(prisma.order_cases.updateMany).not.toHaveBeenCalled();
});

it("treats an unreadable preflight read as a failed read, not as nothing waiting", async () => {
  // A reply that is not a list used to be read as zero waiting cases, which is the permissive
  // direction: the route went on and recorded an answer on whatever the order had. The read
  // throws instead, and the route answers the error rather than an answer it could not check.
  prisma.order_cases.aggregateRaw.mockImplementationOnce(async () => "not a list of rows");

  const res = makeRes();
  await answerHelpRequest(sellerReq(), res, next);

  expect(next).toHaveBeenCalledTimes(1);
  expect(next.mock.calls[0][0]).toBeInstanceOf(Error);
  expect(res.status).not.toHaveBeenCalledWith(200);
  expect(prisma.order_cases.updateMany).not.toHaveBeenCalled();
  expect(prisma.message.create).not.toHaveBeenCalled();
});

// The row is only written when its transaction commits, so a test can ask what
// a crash at any point would leave behind - which is the whole question here.
const durableRequest = () => {
  const row: any = { id: "req-1" };
  let pending: Record<string, any>[] = [];
  let open = false;
  const apply = (data: Record<string, any>) => {
    for (const [field, value] of Object.entries(data)) {
      if (value === null) delete row[field];
      else row[field] = value;
    }
  };
  const commit = () => {
    apply(Object.assign({}, ...pending));
    pending = [];
  };
  const begin = () => {
    open = true;
    pending = [];
  };
  const end = () => {
    open = false;
    pending = [];
  };
  // unset(field) is an OR of null and absent, so a clause is met when the field
  // has a value. Every claim in this route is one of those.
  const alreadySet = (where: any) =>
    (where?.AND ?? []).some((clause: any) =>
      (clause?.OR ?? []).some((arm: any) => {
        const field = Object.keys(arm)[0];
        return row[field] !== undefined && row[field] !== null;
      })
    );

  prisma.help_requests.updateMany.mockImplementation(async ({ where, data }: any) => {
    if (alreadySet(where)) return { count: 0 };
    if (open) pending.push(data);
    else apply(data);
    return { count: 1 };
  });
  // The route reads the request twice - to find it, and again to decide what to
  // say after a failure - and both reads see this row.
  prisma.help_requests.findUnique.mockImplementation(async () => ({ ...helpRequest, ...row }));

  prisma.$transaction.mockImplementation(async (fn: any) => {
    begin();
    try {
      const result = await fn(asTransactionHandle((globalThis as any).__double.tx));
      commit();
      return result;
    } finally {
      end();
    }
  });

  return { row, begin, commit, end };
};

it("a crash between the claim and the line leaves no stamp, so the request stays answerable", async () => {
  const { row } = durableRequest();
  // What the request looks like to anyone reading it at the moment the line is
  // attempted. A crash here is the case the release loop could not cover: it
  // never runs, so a stamp written before this point is permanent.
  let stampedWhenTheLineWasAttempted: any;
  prisma.message.create.mockImplementation(async () => {
    stampedWhenTheLineWasAttempted = row.sellerFirstReplyAt;
    throw new Error("mongo is down");
  });

  const res = makeRes();
  await answerHelpRequest(sellerReq(), res, next);

  expect(stampedWhenTheLineWasAttempted).toBeUndefined();
  expect(row.sellerFirstReplyAt).toBeUndefined();
  // Nothing to take back, so nothing is taken back: one write, the claim, and
  // the transaction it was in discarded it.
  expect(prisma.help_requests.updateMany).toHaveBeenCalledTimes(1);
  expect(next).toHaveBeenCalledWith(expect.any(Error));

  // And the seller can simply answer it: the request never left their list.
  prisma.message.create.mockResolvedValueOnce({ id: "msg-1" });
  const retry = makeRes();
  const retryNext = jest.fn();
  await answerHelpRequest(sellerReq(), retry, retryNext);

  expect(retryNext).not.toHaveBeenCalled();
  expect(retry.status).toHaveBeenCalledWith(200);
  expect(row.sellerFirstReplyAt).toBeInstanceOf(Date);
});

it("lists only the seller's own unanswered requests, with the order reference", async () => {
  prisma.help_requests.findMany.mockResolvedValue([helpRequest]);
  prisma.orders.findMany.mockResolvedValue([{ id: helpRequest.orderId, status: "Paid" }]);

  const res = makeRes();
  await listSellerHelpRequests({ seller: { id: "seller-1" }, query: {} } as any, res, next);

  const where = prisma.help_requests.findMany.mock.calls[0][0].where;
  expect(where.shopId).toBe("shop-1");
  // Open means unanswered. A case on the request does not take it off this list:
  // the case is waiting on the same answer.
  expect(JSON.stringify(where)).toContain("sellerFirstReplyAt");
  expect(JSON.stringify(where)).not.toContain("caseOpenedAt");

  const body = res.json.mock.calls[0][0];
  expect(body.requests[0]).toMatchObject({
    id: "req-1",
    orderRef: "#B9C0D1",
    type: "damaged",
    orderStatus: "Paid",
  });
});

// Row 494: the list read the newest fifty and answered with no total, so a shop
// with fifty-one open requests could not see the one that had waited longest -
// and that is the one nearest the case window the same row prints. The queue
// pages now, and the first page says how many there are.
it("pages the queue so the request that waited longest is reachable, and says how many there are", async () => {
  // Fifty-one open requests, oldest first in this array. The handler reads
  // newest-first, so the last element is the one page one must not be able to
  // reach without a second page.
  const open = Array.from({ length: 51 }, (_, index) => ({
    ...helpRequest,
    id: `req-${index + 1}`,
    orderId: `65f1a2b3c4d5e6f7a8b9c0${String(index + 1).padStart(2, "0")}`,
    createdAt: new Date(Date.UTC(2026, 11, 1, 0, 0, index)),
  }));
  prisma.help_requests.count.mockResolvedValue(open.length);
  prisma.help_requests.findMany.mockImplementation(async (args: any) => {
    const skip = Number(args.skip ?? 0);
    const take = Number(args.take ?? 50);
    return open.slice().reverse().slice(skip, skip + take);
  });

  const first = makeRes();
  await listSellerHelpRequests({ seller: { id: "seller-1" }, query: {} } as any, first, next);
  const firstBody = first.json.mock.calls[0][0];

  // The first page reports a total: a page with no total is a page that reads
  // as the whole queue.
  expect(firstBody.total).toBe(51);
  expect(firstBody.page).toBe(1);
  expect(firstBody.totalPages).toBe(2);
  expect(firstBody.requests).toHaveLength(50);
  // The oldest request is not on it - that is the defect this row names.
  expect(firstBody.requests.map((row: any) => row.id)).not.toContain("req-1");

  const second = makeRes();
  await listSellerHelpRequests({ seller: { id: "seller-1" }, query: { page: "2" } } as any, second, next);
  const secondBody = second.json.mock.calls[0][0];

  // The 51st is reachable, and it is the one that has waited longest.
  expect(secondBody.page).toBe(2);
  expect(secondBody.requests).toHaveLength(1);
  expect(secondBody.requests[0].id).toBe("req-1");
  expect(prisma.help_requests.findMany.mock.calls[1][0].skip).toBe(50);
  // Both pages count the same queue, so the total is the queue and not the page.
  expect(prisma.help_requests.count).toHaveBeenCalledTimes(2);
});

// The limiter both routes use. byUser reads req.user.id, and a seller token lands
// on req.seller, so a limiter built with byUser would count every seller behind
// one address as one caller.
describe("the seller limiter", () => {
  const fs = require("fs");
  const path = require("path");
  // The limiter is built in the routes file now, where static analysis can see
  // it, so the source read has to follow it there.
  const source = fs.readFileSync(
    path.resolve(__dirname, "../../apps/order-service/src/routes/order.routes.ts"),
    "utf8"
  );
  const at = source.indexOf("export const caseSellerRateLimiter");
  const block = source.slice(at, at + 900);

  it("keys on the seller account, not the address", () => {
    expect(at).toBeGreaterThan(-1);
    expect(block).toContain("keyGenerator");
    expect(block).toContain("seller?.id");
    expect(block).not.toContain("byUser: true");
  });
});

// The two writes are one transaction, so a half-written answer cannot exist: a
// line with no notice leaves the buyer reading an answer the retry writes again,
// and a notice with no line sends them to an empty chat.
it("writes the claim, the line and the notice in one transaction", async () => {
  const order: string[] = [];
  prisma.$transaction.mockImplementationOnce(async (fn: any) => {
    order.push("begin");
    const result = await fn(asTransactionHandle((globalThis as any).__double.tx));
    order.push("commit");
    return result;
  });
  prisma.help_requests.updateMany.mockImplementation(async () => {
    order.push("claim");
    return { count: 1 };
  });
  prisma.message.create.mockImplementation(async () => {
    order.push("line");
    return { id: "msg-1" };
  });
  prisma.notifications.create.mockImplementation(async () => {
    order.push("notice");
    return { id: "note-1" };
  });

  const res = makeRes();
  await answerHelpRequest(sellerReq(), res, next);

  // The claim is inside, between begin and commit. Written before the
  // transaction it was a stamp nobody could undo if the process died next.
  expect(order).toEqual(["begin", "claim", "line", "notice", "commit"]);
  expect(prisma.$transaction).toHaveBeenCalledTimes(1);
  expect(res.status).toHaveBeenCalledWith(200);
});

it("a commit the seller never saw cannot be answered a second time", async () => {
  const { row, begin, commit, end } = durableRequest();
  // The writes landed, the answer to the seller did not: the connection dropped
  // after the commit. The route cannot tell this from a failure, and the seller
  // will click again.
  prisma.$transaction.mockImplementationOnce(async (fn: any) => {
    begin();
    try {
      const result = await fn(asTransactionHandle((globalThis as any).__double.tx));
      commit();
      throw new Error("the connection dropped after the commit");
    } finally {
      end();
    }
  });

  const res = makeRes();
  await answerHelpRequest(sellerReq(), res, next);

  expect(next).toHaveBeenCalledWith(expect.any(Error));
  expect(row.sellerFirstReplyAt).toBeInstanceOf(Date);
  // Nothing was released: the stamp and the line it stands for are one commit,
  // so there is no stamp to take back and no way to write the line twice.
  expect(prisma.help_requests.updateMany).toHaveBeenCalledTimes(1);

  const retry = makeRes();
  const retryNext = jest.fn();
  await answerHelpRequest(sellerReq(), retry, retryNext);

  expect(retryNext).not.toHaveBeenCalled();
  expect(retry.status).toHaveBeenCalledWith(409);
  // One line, one notice, across both attempts.
  expect(prisma.message.create).toHaveBeenCalledTimes(1);
  expect(prisma.notifications.create).toHaveBeenCalledTimes(1);
});

it("answers 409 when the claim lost a write conflict, not 500", async () => {
  // The other attempt's transaction committed the stamp while this one held the
  // document; Mongo aborts the loser and Prisma reports it as P2034.
  prisma.$transaction.mockImplementationOnce(async () => {
    throw Object.assign(new Error("Transaction failed due to a write conflict or a deadlock."), { code: "P2034" });
  });
  // And the winner's stamp is on the request by the time it is read.
  prisma.help_requests.findUnique.mockResolvedValue({ ...helpRequest, sellerFirstReplyAt: new Date() });

  const res = makeRes();
  await answerHelpRequest(sellerReq(), res, next);

  expect(next).not.toHaveBeenCalled();
  expect(res.status).toHaveBeenCalledWith(409);
  expect(res.json.mock.calls[0][0].message).toBe("This request was already answered.");
  expect(prisma.message.create).not.toHaveBeenCalled();
});

it("does not call a transient failure an answer, because nothing was written", async () => {
  // A step-down, an interrupted operation or a dropped connection carries the
  // same retryable label a write conflict does, and wrote nothing at all. The
  // request still records no answer, so the seller must not be told one exists.
  prisma.$transaction.mockImplementationOnce(async () => {
    throw Object.assign(new Error("connection reset"), { errorLabels: ["TransientTransactionError"] });
  });

  const res = makeRes();
  await answerHelpRequest(sellerReq(), res, next);

  expect(res.status).not.toHaveBeenCalled();
  expect(next).toHaveBeenCalledWith(expect.objectContaining({ message: "connection reset" }));
  const sentences = res.json.mock.calls.map((call) => JSON.stringify(call[0]));
  expect(sentences.some((body) => body.includes("already answered"))).toBe(false);
});

it("answers 404 when the request was deleted between the read and the claim", async () => {
  // The claim counts zero and the request is gone: that is the answer the
  // pre-read would have given, not a failure.
  prisma.help_requests.updateMany.mockResolvedValue({ count: 0 });
  prisma.help_requests.findUnique
    .mockResolvedValueOnce(helpRequest)
    .mockResolvedValue(null);

  const res = makeRes();
  await answerHelpRequest(sellerReq(), res, next);

  expect(next).not.toHaveBeenCalled();
  expect(res.status).toHaveBeenCalledWith(404);
  expect(prisma.message.create).not.toHaveBeenCalled();
});

it("re-reads the request before believing a failure, because the winner commits last", async () => {
  // The conflict aborts the loser before the winner commits, so the first read
  // can still show nothing. Two reads, a few milliseconds apart, and the stamp
  // the second one finds is what decides the sentence.
  const { readAnswerState } = require("../../apps/order-service/src/utils/help-request-answer");
  prisma.help_requests.findUnique
    .mockResolvedValueOnce({ ...helpRequest })
    .mockResolvedValueOnce({ ...helpRequest, sellerFirstReplyAt: new Date() });

  const row = await readAnswerState(prisma, "req-1", { attempts: 3, delayMs: 1 });

  expect(row.sellerFirstReplyAt).toBeInstanceOf(Date);
  expect(prisma.help_requests.findUnique).toHaveBeenCalledTimes(2);
});

// The class this file was migrated for, made self-detecting: a file whose transactions
// never reach the double, or whose writes escape it, fails here rather than passing on a
// callback that ran somewhere else. afterAll, not afterEach: a refusal case that answers
// before any transaction is opened is legitimate, a file where none of them reaches the
// double is not.
afterAll(() => {
  const double = (globalThis as any).__double;
  double.assertTransactionRan();
  double.assertNoEscapes();
});
