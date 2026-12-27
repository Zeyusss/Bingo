// Seven typed answers in, one boolean out: this is the boundary the refund failure
// axis was lost at.
//
// `manual: true` covers two different instructions. The provider could not be read,
// so the money may already be back and the next step is to ask again; or the provider
// refused the check itself, so nobody can say whether a refund exists and a person has
// to look before sending anything.
// Both used to reach the row as `refundStatus: "manual"` with a sentence in
// `refundNote`, and the sweep overwrites that sentence on the next failed attempt,
// so the fact did not survive the write. These cases pin the typed answer that
// carries it instead.

const mockRefunds = { create: jest.fn(), list: jest.fn() };
const mockIntents = { retrieve: jest.fn() };

jest.mock(
  "stripe",
  () => {
    class StripeMock {
      static instances: any[] = [];
      refunds = mockRefunds;
      paymentIntents = mockIntents;
      constructor() {
        StripeMock.instances.push(this);
      }
    }
    return { __esModule: true, default: StripeMock };
  },
  { virtual: true },
);

import { mayBeAskedAgain, processRefund } from "../../apps/order-service/src/utils/processRefund";

const order = (over: Record<string, any> = {}) => ({
  id: "order-1",
  paymentMethod: "Credit Card",
  paymentIntentId: "pi_1",
  total: 100,
  ...over,
});

beforeEach(() => {
  mockRefunds.create.mockReset();
  mockRefunds.list.mockReset();
  mockRefunds.list.mockResolvedValue({ data: [] });
  mockIntents.retrieve.mockReset();
  mockIntents.retrieve.mockResolvedValue({ amount: 10000, amount_refunded: 0 });
});

describe("why a refund is manual", () => {
  it("says provider-unreadable when the provider could not be read, and that one may be asked again", async () => {
    mockRefunds.list.mockRejectedValue(Object.assign(new Error("stripe 500"), { statusCode: 500 }));

    const result = await processRefund(order());

    expect(result.manualReason).toBe("provider-unreadable");
    expect(result.manual).toBe(true);
    expect(mayBeAskedAgain(result.manualReason)).toBe(true);
    expect(mockRefunds.create).not.toHaveBeenCalled();
  });

  it("names the permanent read failure without claiming a refusal, and tells the person to look before sending", async () => {
    mockRefunds.list.mockRejectedValue(Object.assign(new Error("stripe 400"), { statusCode: 400 }));

    const result = await processRefund(order());

    expect(result.manualReason).toBe("provider-unreadable-permanent");
    expect(result.manual).toBe(true);
    expect(mayBeAskedAgain(result.manualReason)).toBe(false);
    expect(mockRefunds.create).not.toHaveBeenCalled();
    // What the person reading this row is told to do, asserted as the fact rather than as the
    // wording: the CHECK was refused, so nobody can say whether a refund already exists; the
    // control they have to open is named; and so is the consequence of sending anyway. That last
    // one is not colour - `settleManualRefund` asks the provider nothing before recording a hand
    // payment, so this sentence is the only guard on the one action that pays a buyer twice.
    expect(result.message).toContain("refused the refund-state check");
    expect(result.message).toContain("nobody can say whether a refund already exists");
    expect(result.message).toContain("dashboard");
    expect(result.message).toContain("pays the buyer twice");
  });

  it("keeps the two answers distinct, which is the whole point of the field", async () => {
    mockRefunds.list.mockRejectedValueOnce(Object.assign(new Error("stripe 500"), { statusCode: 500 }));
    const unread = await processRefund(order());
    mockRefunds.list.mockRejectedValueOnce(Object.assign(new Error("stripe 400"), { statusCode: 400 }));
    const answered = await processRefund(order());

    expect(unread.manualReason).not.toBe(answered.manualReason);
    expect(unread.manual).toBe(answered.manual);
  });

  it("cannot be reached from a real send refusal, and the send's word cannot be reached from a read failure", async () => {
    // The two facts arrive on different channels. A provider refusing a send is a throw carrying
    // `providerRefusal` and it returns no reason at all; the read failing permanently is a returned
    // result with its own reason. A word covering both would put one label on "nobody asked" and
    // "asked and answered no", which is the distinction this field exists to carry.
    mockRefunds.list.mockResolvedValue({ data: [] });
    mockRefunds.create.mockResolvedValue({ id: "re_1", status: "failed" });

    await expect(processRefund(order())).rejects.toMatchObject({ providerRefusal: "failed" });

    mockRefunds.create.mockReset();
    mockRefunds.create.mockResolvedValue({ id: "re_1", status: "succeeded" });
    mockRefunds.list.mockRejectedValue(Object.assign(new Error("stripe 400"), { statusCode: 400 }));

    const read = await processRefund(order());

    expect(read.manualReason).toBe("provider-unreadable-permanent");
    expect(read.manualReason).not.toBe("provider-refused-send");
    expect(mockRefunds.create).not.toHaveBeenCalled();
  });

  it("says no-provider for the arms no provider will ever see, and that one is not a retry either", async () => {
    const paymob = await processRefund(order({ paymentMethod: "Paymob" }));
    const noIntent = await processRefund(order({ paymentIntentId: null }));

    expect(paymob.manualReason).toBe("no-provider");
    expect(noIntent.manualReason).toBe("no-provider");
    expect(mayBeAskedAgain(paymob.manualReason)).toBe(false);
    expect(mayBeAskedAgain(noIntent.manualReason)).toBe(false);
  });
});
