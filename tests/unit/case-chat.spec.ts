// The lines this service writes into the buyer and seller's conversation.
//
// Two things are pinned here and both are the reason the file exists: the buyer's
// own words survive the ask, and a message the seller types is not an answer - it
// writes a message row and nothing else, so it cannot stamp sellerFirstReplyAt or
// move a case.
const messageCreate = jest.fn();
const helpUpdateMany = jest.fn();
const caseUpdateMany = jest.fn();

const prisma: any = {
  shops: { findUnique: jest.fn() },
  help_requests: { findFirst: jest.fn(), updateMany: helpUpdateMany },
  order_cases: { updateMany: caseUpdateMany },
  conversationGroup: { findFirst: jest.fn(), create: jest.fn() },
  participant: { createMany: jest.fn() },
  message: { create: messageCreate },
};

jest.mock("@packages/libs/prisma", () => ({ __esModule: true, default: prisma }));
jest.mock("@packages/libs/redis/message.redis", () => ({
  incrementUnseenCount: jest.fn().mockResolvedValue(true),
  unseenMessageKey: (a: string, b: string, c: string) => `${a}:${b}:${c}`,
}));
jest.mock("@packages/libs/redis/chat-live-bus", () => ({
  publishChatLive: jest.fn().mockResolvedValue(true),
}));

import {
  caseAnsweredLine,
  caseAwaitingSellerLine,
  caseDecidedLine,
  caseOpenedLine,
  caseReopenedLine,
  helpRequestLabel,
  writeBuyerAsk,
  writeSellerMessage,
  writeSystemLine,
} from "../../apps/order-service/src/utils/case-chat";
import { SYSTEM_SENDER_ID, SYSTEM_SENDER_TYPE } from "../../apps/order-service/src/utils/help-request-answer";

const ORDER = "0123456789abcdef01234567";

beforeEach(() => {
  jest.clearAllMocks();
});

describe("the buyer's words are the row, and the label is beside it", () => {
  it("writes the words as the buyer's own message, unchanged and uncut", async () => {
    // The classification is a label, never a cut, and it is never a substitute: a
    // request is the buyer's sentence, and a quote in a system line would be
    // somebody else's voice reporting what they said.
    const words = "the parcel arrived open and the seal was broken. ".repeat(40).trim();

    await writeBuyerAsk(prisma, {
      conversationId: "conv-1",
      buyerId: "buyer-1",
      content: words,
      now: new Date("2026-01-01T00:00:00Z"),
    });

    const data = messageCreate.mock.calls[0][0].data;
    expect(data.senderType).toBe("user");
    expect(data.senderId).toBe("buyer-1");
    expect(data.kind).toBe("message");
    expect(data.content).toBe(words);
    expect(data.content).not.toContain("...");
  });

  it("labels the reason in a sentence with no person in it and no instruction", () => {
    const label = helpRequestLabel({ orderId: ORDER, type: "damaged" });

    expect(label).toContain("A help request was made on order #234567");
    expect(label).toContain("(it arrived damaged)");
    // Neither reader is named, and neither is told to open anything: one of them is
    // already looking at the order, and the other is being handed a thread.
    expect(label).not.toMatch(/the buyer/i);
    expect(label).not.toMatch(/\byou\b/i);
    expect(label).not.toContain("Open the order");
  });
});

describe("the case lines name the state and the money only as far as it is known", () => {
  it("says the case opened and that the seller's clock is running", () => {
    const line = caseOpenedLine({ orderId: ORDER, type: "not_received" });
    expect(line).toContain("A case was opened on order #234567");
    expect(line).toContain("The seller has 48 hours to answer");
  });

  it("says an admin asked the seller, and says the seller answered", () => {
    expect(caseAwaitingSellerLine({ orderId: ORDER })).toContain("An admin asked the seller");
    expect(caseAnsweredLine({ orderId: ORDER })).toContain("An admin is reviewing it");
    expect(caseReopenedLine({ orderId: ORDER })).toContain("was reopened");
  });

  it("claims the refund was issued only when the money moved, and says otherwise when it has not", () => {
    const issued = caseDecidedLine({ orderId: ORDER, outcome: "full_refund", amountMinor: 42000, refundIssued: true });
    const pending = caseDecidedLine({ orderId: ORDER, outcome: "full_refund", amountMinor: 42000, refundIssued: false });

    expect(issued).toContain("The refund has been issued.");
    expect(pending).toContain("still being processed");
    expect(pending).not.toContain("has been issued");
    // The outcome is stated either way: a decision is a decision whether or not the
    // provider has answered yet.
    expect(pending).toContain("refunded in full");
  });

  it("says what a no-refund decision means for the money", () => {
    const line = caseDecidedLine({ orderId: ORDER, outcome: "no_refund", refundIssued: false });
    expect(line).toContain("no refund is owed");
    expect(line).toContain("released to the seller");
  });
});

describe("a system line and a seller's message are different rows", () => {
  it("writes a system line with nobody as its sender", async () => {
    messageCreate.mockResolvedValue({ id: "m1" });
    const now = new Date("2026-12-10T00:00:00Z");

    await writeSystemLine(prisma, { conversationId: "c1", content: "hello", now });

    const data = messageCreate.mock.calls[0][0].data;
    expect(data).toMatchObject({
      conversationId: "c1",
      senderId: SYSTEM_SENDER_ID,
      senderType: SYSTEM_SENDER_TYPE,
      kind: "system",
      content: "hello",
    });
  });

  it("writes the seller's message as the seller, and writes nothing else", async () => {
    messageCreate.mockResolvedValue({ id: "m2" });
    const now = new Date("2026-12-10T00:00:00Z");

    await writeSellerMessage(prisma, {
      conversationId: "c1",
      sellerId: "seller-1",
      content: "can you send a photo?",
      now,
    });

    const data = messageCreate.mock.calls[0][0].data;
    expect(data).toMatchObject({
      senderId: "seller-1",
      senderType: "seller",
      kind: "message",
      content: "can you send a photo?",
    });
    // Conversation, not a decision: no stamp on the request and no case moved.
    expect(helpUpdateMany).not.toHaveBeenCalled();
    expect(caseUpdateMany).not.toHaveBeenCalled();
  });
});
