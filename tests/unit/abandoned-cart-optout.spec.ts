jest.mock("nodemailer", () => ({
  __esModule: true,
  default: { createTransport: jest.fn(() => ({ sendMail: jest.fn() })) },
}));

jest.mock("@packages/libs/prisma", () => ({
  __esModule: true,
  default: {
    abandoned_carts: {
      findUnique: jest.fn(),
      upsert: jest.fn(),
      deleteMany: jest.fn(),
      updateMany: jest.fn(),
    },
    cart_items: { findMany: jest.fn() },
    users: { findUnique: jest.fn() },
  },
}));

import prisma from "@packages/libs/prisma";
import {
  hasOptedOut,
  optOutOfCartEmails,
  removeAbandonedCartRecord,
  sendAbandonedCartEmail,
} from "../../apps/product-service/src/services/abandoned-cart.service";

const db = prisma as any;

describe("abandoned cart opt-out", () => {
  beforeEach(() => jest.clearAllMocks());

  it("saves the opt-out for the user", async () => {
    await optOutOfCartEmails("u1");
    expect(db.abandoned_carts.upsert).toHaveBeenCalledWith({
      where: { userId: "u1" },
      update: { emailOptOut: true },
      create: { userId: "u1", emailOptOut: true },
    });
  });

  it("reads the opt-out flag", async () => {
    db.abandoned_carts.findUnique.mockResolvedValue({ emailOptOut: true });
    expect(await hasOptedOut("u1")).toBe(true);
    db.abandoned_carts.findUnique.mockResolvedValue(null);
    expect(await hasOptedOut("u1")).toBe(false);
  });

  it("does not send to an opted-out user", async () => {
    db.abandoned_carts.findUnique.mockResolvedValue({ emailOptOut: true });
    await sendAbandonedCartEmail({
      userId: "u1",
      userEmail: "a@b.c",
      userName: "A",
      cartItems: [],
      totalAmount: 0,
      lastUpdated: new Date(),
    });
    expect(db.abandoned_carts.upsert).not.toHaveBeenCalled();
  });

  it("remove deletes plain rows and only resets opted-out rows", async () => {
    await removeAbandonedCartRecord("u1");
    expect(db.abandoned_carts.deleteMany).toHaveBeenCalledWith({
      where: { userId: "u1", emailOptOut: false },
    });
    expect(db.abandoned_carts.updateMany).toHaveBeenCalledWith({
      where: { userId: "u1", emailOptOut: true },
      data: { emailSentAt: null, emailCount: 0 },
    });
  });
});
