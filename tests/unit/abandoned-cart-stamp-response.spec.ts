// What the admin reads after triggering a reminder. The email going out and the
// record of it landing are two facts, and the response used to state only the
// first - so an admin whose stamp failed read "sent successfully" and had no way
// to know the buyer could be emailed again.
jest.mock("../../apps/product-service/src/services/abandoned-cart.service", () => ({
  getAbandonedCarts: jest.fn(),
  getAbandonedCartsPage: jest.fn(),
  processAbandonedCarts: jest.fn(),
  getAbandonedCartStats: jest.fn(),
  sendAbandonedCartEmail: jest.fn(),
  trackAbandonedCart: jest.fn(),
  optOutOfCartEmails: jest.fn(),
  removeAbandonedCartRecord: jest.fn(),
}));

jest.mock("@packages/utils/unsubscribe-token", () => ({
  isValidUnsubscribeToken: jest.fn(),
}));

jest.mock("@packages/libs/prisma", () => ({ __esModule: true, default: {} }));

import {
  getAbandonedCarts,
  sendAbandonedCartEmail,
} from "../../apps/product-service/src/services/abandoned-cart.service";
import { sendTestAbandonedCartEmail } from "../../apps/product-service/src/controllers/abandoned-cart";

const carts = getAbandonedCarts as jest.Mock;
const send = sendAbandonedCartEmail as jest.Mock;

const run = async () => {
  const res: any = { status: jest.fn().mockReturnThis(), json: jest.fn() };
  const req: any = { body: { userId: "u1" } };
  await sendTestAbandonedCartEmail(req, res, jest.fn());
  return res.json.mock.calls[0][0];
};

describe("the admin's answer when the reminder's record did not land", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    carts.mockResolvedValue([
      {
        userId: "u1",
        userEmail: "buyer@example.test",
        userName: "Buyer",
        cartItems: [{ id: "p1", name: "Kettle", price: 10, quantity: 1, image: null }],
        totalAmount: 10,
        lastUpdated: new Date(),
      },
    ]);
  });

  it("says the email went out and the record did not", async () => {
    send.mockResolvedValue({ sent: true, stampRecorded: false });

    const body = await run();

    expect(body.success).toBe(true);
    expect(body.message).toContain("was sent");
    expect(body.message).toContain("record of it could not be updated");
    expect(body.message).toContain("second reminder");
    expect(body.data).toEqual({ sent: true, stampRecorded: false });
  });

  it("does not tell the admin an email was sent to a buyer who opted out", async () => {
    // The one state where nothing was sent and nothing needed recording. Told as
    // "sent, but the record could not be updated" it reads as a delivery that
    // happened, to a buyer who had asked not to be written to - and no reminder
    // was coming, so the admin had no way to learn the truth from the screen.
    send.mockResolvedValue({ sent: false, stampRecorded: false });

    const body = await run();

    expect(body.outcome).toBe("opted_out");
    expect(body.message).toContain("opted out");
    expect(body.message).not.toMatch(/email sent/i);
    expect(body.data).toEqual({ sent: false, stampRecorded: false });
  });

  it("does not invent a problem when the stamp landed", async () => {
    send.mockResolvedValue({ sent: true, stampRecorded: true });

    const body = await run();

    expect(body.message).toBe("Test abandoned cart email sent successfully");
    expect(body.message).not.toContain("could not be updated");
    expect(body.data).toEqual({ sent: true, stampRecorded: true });
  });
});
