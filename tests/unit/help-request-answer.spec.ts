// Row 484: the seller's answer to a help request.
//
// Zeyad's decision: the answer lands in the buyer and seller's existing chat as a
// system line, visible to both sides, with no separate case thread. Declining is
// an answer too, and either answer stamps sellerFirstReplyAt, which is what the
// case windows read. The message model had no way to say "the platform wrote
// this" - the inbox draws anything that is not your own role as the other
// person's bubble - so the line carries kind "system" and senderType "system"
// with the seller's id, and both inboxes render it as a line.
const prisma: any = {
  // Both writes go through one transaction, so the mock runs the callback with
  // itself as the client.
  $transaction: jest.fn(async (fn: any) => fn(prisma)),
  shops: { findUnique: jest.fn() },
  help_requests: { findUnique: jest.fn(), findMany: jest.fn(), updateMany: jest.fn() },
  orders: { findMany: jest.fn() },
  conversationGroup: { findFirst: jest.fn(), create: jest.fn() },
  participant: { createMany: jest.fn(), deleteMany: jest.fn() },
  message: { create: jest.fn() },
  notifications: { create: jest.fn() },
};

jest.mock("@packages/libs/prisma", () => ({ __esModule: true, default: prisma }));

const mockLoggerError = jest.fn();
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

let next: jest.Mock;

beforeEach(() => {
  jest.clearAllMocks();
  next = jest.fn();
  prisma.shops.findUnique.mockResolvedValue({ id: "shop-1", sellerId: "seller-1" });
  prisma.help_requests.findUnique.mockResolvedValue(helpRequest);
  prisma.help_requests.updateMany.mockResolvedValue({ count: 1 });
  prisma.conversationGroup.findFirst.mockResolvedValue({ id: "conv-1" });
  prisma.message.create.mockResolvedValue({ id: "msg-1" });
  prisma.notifications.create.mockResolvedValue({ id: "note-1" });
  prisma.$transaction.mockImplementation(async (fn: any) => fn(prisma));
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
  expect(written.content).toContain("#B9C0D1");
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
  expect(written.content).toContain("#B9C0D1");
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

  const res = makeRes();
  await answerHelpRequest(sellerReq(), res, next);

  expect(prisma.message.create).not.toHaveBeenCalled();
  expect(res.status).toHaveBeenCalledWith(409);
});

it("does not answer a request whose buyer has opened a case", async () => {
  prisma.help_requests.findUnique.mockResolvedValue({ ...helpRequest, caseOpenedAt: new Date() });

  const res = makeRes();
  await answerHelpRequest(sellerReq(), res, next);

  expect(prisma.message.create).not.toHaveBeenCalled();
  expect(prisma.help_requests.updateMany).not.toHaveBeenCalled();
  expect(res.status).toHaveBeenCalledWith(409);
});

it("releases the stamp when the line cannot be written, so the request is answerable again", async () => {
  prisma.message.create.mockRejectedValueOnce(new Error("mongo is down"));

  const res = makeRes();
  await answerHelpRequest(sellerReq(), res, next);

  // A stamp with no line would say the seller answered a buyer who was never
  // told, so the claim is taken back and the failure goes to the error middleware.
  expect(prisma.help_requests.updateMany).toHaveBeenCalledTimes(2);
  expect(prisma.help_requests.updateMany.mock.calls[1][0].data.sellerFirstReplyAt).toBeNull();
  expect(next).toHaveBeenCalledWith(expect.any(Error));
});

it("lists only the seller's own unanswered requests, with the order reference", async () => {
  prisma.help_requests.findMany.mockResolvedValue([helpRequest]);
  prisma.orders.findMany.mockResolvedValue([{ id: helpRequest.orderId, status: "Paid" }]);

  const res = makeRes();
  await listSellerHelpRequests({ seller: { id: "seller-1" }, query: {} } as any, res, next);

  const where = prisma.help_requests.findMany.mock.calls[0][0].where;
  expect(where.shopId).toBe("shop-1");
  // Open means unanswered and no case: once a case is open it has left the
  // seller's hands.
  expect(JSON.stringify(where)).toContain("sellerFirstReplyAt");
  expect(JSON.stringify(where)).toContain("caseOpenedAt");

  const body = res.json.mock.calls[0][0];
  expect(body.requests[0]).toMatchObject({
    id: "req-1",
    orderRef: "#B9C0D1",
    type: "damaged",
    orderStatus: "Paid",
  });
});

// The limiter both routes use. byUser reads req.user.id, and a seller token lands
// on req.seller, so a limiter built with byUser would count every seller behind
// one address as one caller.
describe("the seller limiter", () => {
  const fs = require("fs");
  const path = require("path");
  const source = fs.readFileSync(
    path.resolve(__dirname, "../../apps/order-service/src/middleware/rateLimiter.ts"),
    "utf8"
  );
  const at = source.indexOf("export const caseSellerRateLimiter");
  const block = source.slice(at, at + 900);

  it("keys on the seller account, not the address", () => {
    expect(block).toContain("keyGenerator");
    expect(block).toContain("req.seller?.id");
    expect(block).not.toContain("byUser: true");
  });

// The two writes are one transaction, so a half-written answer cannot exist: a
// line with no notice leaves the buyer reading an answer the retry writes again,
// and a notice with no line sends them to an empty chat.
it("writes the line and the notice in one transaction", async () => {
  const res = makeRes();
  await answerHelpRequest(sellerReq(), res, next);

  expect(prisma.$transaction).toHaveBeenCalledTimes(1);
  expect(prisma.message.create).toHaveBeenCalledTimes(1);
  expect(prisma.notifications.create).toHaveBeenCalledTimes(1);
});

it("releases the stamp when the notice fails after the line, because the line is rolled back with it", async () => {
  // The transaction is what makes this "nothing was written": message.create
  // succeeded inside it, the notice did not, so the line is gone too.
  prisma.notifications.create.mockRejectedValueOnce(new Error("notifications are down"));
  prisma.$transaction.mockImplementationOnce(async (fn: any) => {
    throw new Error("transaction rolled back");
  });

  const res = makeRes();
  await answerHelpRequest(sellerReq(), res, next);

  expect(prisma.help_requests.updateMany).toHaveBeenCalledTimes(2);
  expect(prisma.help_requests.updateMany.mock.calls[1][0].data.sellerFirstReplyAt).toBeNull();
  expect(next).toHaveBeenCalledWith(expect.any(Error));
  expect(res.status).not.toHaveBeenCalledWith(200);
});

it("says loudly when the release itself fails, instead of leaving a silent unanswerable request", async () => {
  prisma.message.create.mockRejectedValueOnce(new Error("mongo is down"));
  prisma.$transaction.mockImplementationOnce(async () => {
    throw new Error("mongo is down");
  });
  // The claim succeeded, so the first updateMany is the claim; every release
  // attempt after it fails.
  prisma.help_requests.updateMany
    .mockResolvedValueOnce({ count: 1 })
    .mockRejectedValue(new Error("mongo is still down"));

  const res = makeRes();
  await answerHelpRequest(sellerReq(), res, next);

  // Retried rather than given up on in one go.
  expect(prisma.help_requests.updateMany.mock.calls.length).toBeGreaterThanOrEqual(4);
  const logged = mockLoggerError.mock.calls.map((call) => String(call[0]));
  expect(logged.some((line) => line.includes("the release failed") && line.includes("req-1"))).toBe(true);
  expect(next).toHaveBeenCalledWith(expect.any(Error));
});
});
