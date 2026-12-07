// The abandonment email goes out, and then the record of it is written. That
// second write used to fail into `console.error` and return nothing, so the
// caller could not tell a stamp that landed from one that did not, and every
// trigger answered "sent successfully" either way. Without the stamp
// `emailSentAt` does not move, so the next window can email the same buyer
// again, and the count the recovery figures add up misses the send.
jest.mock("nodemailer", () => ({
  __esModule: true,
  default: { createTransport: jest.fn(() => ({ sendMail: jest.fn() })) },
}));

jest.mock("@packages/libs/prisma", () => ({
  __esModule: true,
  default: {
    abandoned_carts: { findUnique: jest.fn(), upsert: jest.fn(), deleteMany: jest.fn(), updateMany: jest.fn() },
    cart_items: { findMany: jest.fn() },
    users: { findUnique: jest.fn() },
  },
}));

jest.mock("@packages/mail", () => ({ sendEmail: jest.fn() }));

jest.mock("@packages/utils/unsubscribe-token", () => ({
  unsubscribeUrlFor: jest.fn().mockReturnValue("https://example.test/u"),
}));

import prisma from "@packages/libs/prisma";
import { sendEmail } from "@packages/mail";
import { sendAbandonedCartEmail } from "../../apps/product-service/src/services/abandoned-cart.service";

const db = prisma as any;
const mail = sendEmail as jest.Mock;

const cart = {
  userId: "u1",
  userEmail: "buyer@example.test",
  userName: "Buyer",
  cartItems: [{ id: "p1", name: "Kettle", price: 10, quantity: 1, image: null }],
  totalAmount: 10,
  lastUpdated: new Date(),
};

describe("the abandonment email's stamp", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    db.abandoned_carts.findUnique.mockResolvedValue(null);
    db.abandoned_carts.upsert.mockResolvedValue({});
    mail.mockResolvedValue(true);
  });

  it("reports the stamp when it lands", async () => {
    const result = await sendAbandonedCartEmail(cart);
    expect(result).toEqual({ sent: true, stampRecorded: true });
    expect(mail).toHaveBeenCalledTimes(1);
  });

  it("still reports the send, and names the record it could not write, when the stamp fails", async () => {
    db.abandoned_carts.upsert.mockRejectedValue(new Error("write conflict"));
    const consoleError = jest.spyOn(console, "error").mockImplementation(() => {});

    const result = await sendAbandonedCartEmail(cart);

    // The email is out: that fact does not change because the record failed.
    expect(mail).toHaveBeenCalledTimes(1);
    expect(result).toEqual({ sent: true, stampRecorded: false });
    // And the failure says which buyer, and what it costs - a second reminder.
    const said = consoleError.mock.calls.map((call: any[]) => String(call[0])).join("\n");
    expect(said).toContain("u1");
    expect(said).toContain("could not be written");
    expect(said).toContain("may be sent again");
  });

  it("does not claim a send when the buyer has opted out", async () => {
    db.abandoned_carts.findUnique.mockResolvedValue({ emailOptOut: true });

    expect(await sendAbandonedCartEmail(cart)).toEqual({ sent: false, stampRecorded: false });
    expect(mail).not.toHaveBeenCalled();
    expect(db.abandoned_carts.upsert).not.toHaveBeenCalled();
  });
});
