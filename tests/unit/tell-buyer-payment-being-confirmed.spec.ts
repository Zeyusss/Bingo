// What the buyer is actually told when their payment lands on an order whose
// stock was released before it arrived (row 205).
//
// The refund notice next door is tested by the branch that sends it. This is
// the other message: the order is neither completed nor refunded, a person will
// decide, and the buyer has paid. The words matter as much as the sending - a
// notice that promises a refund, or a date, would be a promise nobody can keep.
jest.mock("stripe", () => class StripeMock {}, { virtual: true });
jest.mock("@packages/libs/redis", () => ({
  __esModule: true,
  default: { get: jest.fn(), del: jest.fn(), set: jest.fn() },
}));
jest.mock("@packages/libs/prisma", () => ({
  __esModule: true,
  default: {
    notifications: { create: jest.fn() },
    users: { findUnique: jest.fn() },
    products: { findUnique: jest.fn() },
  },
}));
jest.mock("@packages/mail", () => ({ sendEmail: jest.fn().mockResolvedValue(undefined) }));
jest.mock("@packages/libs/logs/structured-logger", () => {
  const logger = { info: jest.fn(), warning: jest.fn(), success: jest.fn(), error: jest.fn(), debug: jest.fn() };
  return { createLogger: () => logger };
});

import prisma from "@packages/libs/prisma";
import { sendEmail } from "@packages/mail";
import { tellBuyerThePaymentIsBeingConfirmed } from "../../apps/order-service/src/controllers/order/shared";

const db = prisma as any;
const mail = sendEmail as jest.Mock;

const details = { userId: "user-1", orderIds: ["o3"], amount: 75 };

beforeEach(() => {
  jest.clearAllMocks();
  db.notifications.create.mockResolvedValue({});
  db.users.findUnique.mockResolvedValue({ name: "Zeyad", email: "z@example.com" });
});

describe("the buyer's in-app notice", () => {
  it("is addressed to the buyer, not an admin", async () => {
    await tellBuyerThePaymentIsBeingConfirmed(details);

    expect(db.notifications.create).toHaveBeenCalledTimes(1);
    const { data } = db.notifications.create.mock.calls[0][0];
    expect(data.creatorId).toBe("user-1");
    expect(data.receiverId).toBe("user-1");
    expect(data.redirect_link).toBe("/order/o3");
  });

  it("says the payment arrived and the order is being confirmed, and promises nothing else", async () => {
    await tellBuyerThePaymentIsBeingConfirmed(details);

    const { data } = db.notifications.create.mock.calls[0][0];
    expect(data.title).toContain("confirming your order");
    expect(data.message).toContain("75.00 EGP");
    expect(data.message).toContain("being confirmed");
    // Neither a refund nor a delivery date: the order is untouched, and what
    // happens to it is a person's decision.
    expect(data.message.toLowerCase()).not.toContain("refund");
    expect(data.message.toLowerCase()).not.toContain("shipped");
    expect(data.message.toLowerCase()).not.toMatch(/\d+ (day|business day)s?/);
  });

  it("scopes the figure to the orders it names instead of calling it the buyer's payment", async () => {
    // A session can complete one order and strand another, so the sum here is
    // not always what the buyer was charged. A notice that called it "your
    // payment" would contradict their bank statement.
    await tellBuyerThePaymentIsBeingConfirmed({ userId: "user-1", orderIds: ["o3", "o9"], amount: 75 });

    const { data } = db.notifications.create.mock.calls[0][0];
    expect(data.message).toContain("for order(s) #o3, #o9");
    expect(data.message).toContain("75.00 EGP");
    expect(data.message).not.toContain("your payment of");
  });

  it("promises no channel it does not have", async () => {
    // The refund settle path sends an in-app notification and no email, so a
    // promise to email would be broken exactly when the buyer is refunded.
    await tellBuyerThePaymentIsBeingConfirmed(details);

    const { data } = db.notifications.create.mock.calls[0][0];
    expect(data.message).toContain("we will let you know");
    expect(data.message.toLowerCase()).not.toContain("email you");
  });
});

describe("the buyer's email", () => {
  it("goes to the buyer's address with the being-confirmed template", async () => {
    await tellBuyerThePaymentIsBeingConfirmed(details);

    expect(mail).toHaveBeenCalledTimes(1);
    const [to, subject, template, vars] = mail.mock.calls[0];
    expect(to).toBe("z@example.com");
    expect(subject).toContain("being confirmed");
    expect(template).toBe("order-being-confirmed");
    expect(vars).toEqual({ name: "Zeyad", orderIds: ["o3"], amount: "75.00" });
  });

  it("does not send to an address the buyer does not have", async () => {
    db.users.findUnique.mockResolvedValue({ name: "Zeyad", email: null });

    await tellBuyerThePaymentIsBeingConfirmed(details);

    expect(mail).not.toHaveBeenCalled();
    // The in-app notice is already written, so the buyer still hears it.
    expect(db.notifications.create).toHaveBeenCalledTimes(1);
  });

  it("keeps the in-app notice when the mail server fails", async () => {
    mail.mockRejectedValueOnce(new Error("smtp down"));

    await expect(tellBuyerThePaymentIsBeingConfirmed(details)).resolves.toBeUndefined();
    expect(db.notifications.create).toHaveBeenCalledTimes(1);
  });
});

describe("the email template", () => {
  const fs = require("node:fs");
  const path = require("node:path");
  const template = fs.readFileSync(
    path.join(__dirname, "../../packages/mail/templates/order-being-confirmed.ejs"),
    "utf8",
  );

  it("labels the figure as the amount for the named orders", () => {
    expect(template).toContain("Amount for these orders:");
    expect(template).not.toContain("Amount paid:");
  });

  it("does not presuppose packing or promise an email", () => {
    expect(template).not.toContain("pack it");
    expect(template.toLowerCase()).not.toContain("we will email you");
    expect(template).toContain("we will let you know");
  });

  it("says nothing about a refund", () => {
    expect(template.toLowerCase()).not.toContain("refund");
  });
});
