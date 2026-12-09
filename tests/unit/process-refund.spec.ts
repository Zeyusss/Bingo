// Refunds: the provider call carries an idempotency key per order, so repeating it cannot refund twice.
const create = jest.fn().mockResolvedValue({ id: "re_1", status: "succeeded" });
const list = jest.fn();
const retrieve = jest.fn();
jest.mock("stripe", () => class StripeMock { refunds = { create, list }; paymentIntents = { retrieve }; }, { virtual: true });

const mockLogLines: string[] = [];
jest.mock("@packages/libs/logs/structured-logger", () => ({
  __esModule: true,
  createLogger: () => ({
    info: (line: string) => mockLogLines.push(String(line)),
    warning: (line: string) => mockLogLines.push(String(line)),
    error: (line: string) => mockLogLines.push(String(line)),
  }),
}));

import { processRefund, refundAlreadyIssued, refundStateAtProvider } from "../../apps/order-service/src/utils/processRefund";

beforeEach(() => {
  mockLogLines.length = 0;
  create.mockClear();
  list.mockReset();
  // Nothing is at the provider unless a test says so: processRefund asks before
  // it sends (row 1472), and an unanswered question is not "no refund".
  list.mockResolvedValue({ data: [] });
  retrieve.mockReset();
  // a destination charge with a platform fee unless a test says otherwise
  retrieve.mockResolvedValue({ transfer_data: { destination: "acct_1" }, application_fee_amount: 100 });
});

it("refunds the order's share, reverses the seller's transfer and returns the platform fee", async () => {
  const result = await processRefund({ id: "order-1", paymentMethod: "Credit Card", paymentIntentId: "pi_1", total: 10 });
  expect(result.refunded).toBe(true);
  // Without reverse_transfer and refund_application_fee the seller keeps their
  // share of a sale that was undone, and the platform keeps its fee.
  expect(create).toHaveBeenCalledWith(
    {
      payment_intent: "pi_1",
      amount: 1000,
      reverse_transfer: true,
      refund_application_fee: true,
      metadata: { orderId: "order-1" },
    },
    { idempotencyKey: "order-refund-order-1" },
  );
});

it("leaves out reverse_transfer when the intent moved no money to a seller", async () => {
  retrieve.mockResolvedValue({ transfer_data: null, application_fee_amount: null });
  await processRefund({ id: "order-2", paymentMethod: "Credit Card", paymentIntentId: "pi_2", total: 10 });
  expect(create).toHaveBeenCalledWith(
    { payment_intent: "pi_2", amount: 1000, metadata: { orderId: "order-2" } },
    { idempotencyKey: "order-refund-order-2" },
  );
});

it("reverses the transfer but not the fee when the intent took no application fee", async () => {
  retrieve.mockResolvedValue({ transfer_data: { destination: "acct_1" }, application_fee_amount: 0 });
  await processRefund({ id: "order-3", paymentMethod: "Credit Card", paymentIntentId: "pi_3", total: 10 });
  const body = create.mock.calls[0][0];
  expect(body.reverse_transfer).toBe(true);
  expect(body).not.toHaveProperty("refund_application_fee");
});

it("does not guess the flags, and does not refund, when the intent cannot be read", async () => {
  retrieve.mockRejectedValue(new Error("stripe down"));
  await expect(
    processRefund({ id: "order-4", paymentMethod: "Credit Card", paymentIntentId: "pi_4", total: 10 }),
  ).rejects.toThrow("stripe down");
  expect(create).not.toHaveBeenCalled();
});

it("says pending when the provider accepted the refund but has not settled it", async () => {
  create.mockResolvedValueOnce({ id: "re_2", status: "pending" });
  const result = await processRefund({ id: "order-5", paymentMethod: "Credit Card", paymentIntentId: "pi_5", total: 10 });
  expect(result.refunded).toBe(false);
  expect(result.pending).toBe(true);
});

it("says pending, not failed, when the refund waits on the buyer's bank", async () => {
  // requires_action is outstanding at Stripe. Throwing here sent the caller into
  // the recovery path, which issued a repair refund on top of it.
  create.mockResolvedValueOnce({ id: "re_5", status: "requires_action" });
  const result = await processRefund({ id: "order-5b", paymentMethod: "Credit Card", paymentIntentId: "pi_5b", total: 10 });
  expect(result.refunded).toBe(false);
  expect(result.pending).toBe(true);
});

it("treats a failed or canceled refund as no money moved", async () => {
  for (const status of ["failed", "canceled"]) {
    create.mockResolvedValueOnce({ id: "re_3", status });
    await expect(
      processRefund({ id: "order-6", paymentMethod: "Credit Card", paymentIntentId: "pi_6", total: 10 }),
    ).rejects.toThrow(new RegExp(`refund ${status}`));
  }
});

it("does not call a refund refunded when the provider answers without a status", async () => {
  create.mockResolvedValueOnce({ id: "re_4" });
  await expect(
    processRefund({ id: "order-7", paymentMethod: "Credit Card", paymentIntentId: "pi_7", total: 10 }),
  ).rejects.toThrow(/no status/);
});

it("marks the settled and the never-attempted cases as not pending", async () => {
  expect((await processRefund({ id: "order-8", paymentMethod: "Credit Card", paymentIntentId: "pi_8", total: 10 })).pending).toBe(false);
  expect((await processRefund({ id: "o", paymentMethod: "Cash on Delivery", paymentIntentId: null, total: 1 })).pending).toBe(false);
});

it("does not call the provider for cash on delivery or a missing payment intent", async () => {
  expect((await processRefund({ id: "o", paymentMethod: "Cash on Delivery", paymentIntentId: null, total: 1 })).refunded).toBe(false);
  expect((await processRefund({ id: "o", paymentMethod: "Credit Card", paymentIntentId: null, total: 1 })).refunded).toBe(false);
  expect(create).not.toHaveBeenCalled();
});

describe("refundAlreadyIssued", () => {
  const order = { id: "order-9", paymentMethod: "Credit Card", paymentIntentId: "pi_9" };

  it("answers issued when this order's refund succeeded or is pending", async () => {
    list.mockResolvedValue({ data: [{ id: "re_1", status: "succeeded", metadata: { orderId: "order-9" } }] });
    expect(await refundAlreadyIssued(order)).toBe("issued");
    list.mockResolvedValue({ data: [{ id: "re_1", status: "pending", metadata: { orderId: "order-9" } }] });
    expect(await refundAlreadyIssued(order)).toBe("issued");
  });

  it("counts a requires_action refund as live, so no repair is issued on top of it", async () => {
    list.mockResolvedValue({
      data: [{ id: "re_wait", status: "requires_action", amount: 2500, metadata: { orderId: "order-9" } }],
    });
    expect(await refundAlreadyIssued({ ...order, total: 25 })).toBe("issued");
    expect(create).not.toHaveBeenCalled();

    // Unattributed, it is still someone's live refund: nothing is issued.
    list.mockResolvedValue({ data: [{ id: "re_wait", status: "requires_action", amount: 5000 }] });
    expect(await refundAlreadyIssued({ ...order, total: 100 })).toBe("unattributable");
    expect(create).not.toHaveBeenCalled();
  });

  it("does not treat another order's refund on the same intent as this order's", async () => {
    // Legacy orders share one PaymentIntent: order A's refund must not make
    // order B look refunded. B is repaired for its own share only.
    list.mockResolvedValue({
      data: [{ id: "re_other", status: "succeeded", amount: 5000, metadata: { orderId: "order-other" } }],
    });

    expect(await refundAlreadyIssued({ ...order, total: 10 })).toBe("issued");
    expect(create).toHaveBeenCalledWith(
      expect.objectContaining({ payment_intent: "pi_9", amount: 1000 }),
      expect.anything(),
    );
  });

  it("attributes a refund with no metadata by its exact amount", async () => {
    list.mockResolvedValue({ data: [{ id: "re_legacy", status: "succeeded", amount: 1000 }] });
    expect(await refundAlreadyIssued({ ...order, total: 10 })).toBe("issued");
    expect(create).not.toHaveBeenCalled();

    // A different amount is not this order's money, and nobody can say whose
    // it is: the order is left for a person instead of being refunded on top
    // of a refund that may already be its own.
    list.mockResolvedValue({ data: [{ id: "re_legacy", status: "succeeded", amount: 5000 }] });
    expect(await refundAlreadyIssued({ ...order, total: 10 })).toBe("unattributable");
    expect(create).not.toHaveBeenCalled();
  });

  it("issues nothing when a live refund on the intent is not this order's money", async () => {
    // The live double refund: a 100 EGP order on a 200 EGP charge, an admin
    // hand-refunding 50 from the dashboard without metadata. Repairing here
    // refunded another 100 on top of the hand refund.
    list.mockResolvedValue({ data: [{ id: "re_hand", status: "succeeded", amount: 5000 }] });
    expect(await refundAlreadyIssued({ ...order, total: 100 })).toBe("unattributable");
    expect(create).not.toHaveBeenCalled();

    // Still in flight counts the same: the money may already be gone.
    list.mockResolvedValue({ data: [{ id: "re_hand", status: "pending", amount: 5000 }] });
    expect(await refundAlreadyIssued({ ...order, total: 100 })).toBe("unattributable");
    expect(create).not.toHaveBeenCalled();
  });

  it("answers partial, not unattributable, when the order's own refunds do not cover its share", async () => {
    // The refund carries this order's id, so it is attributable - it just is not
    // the whole share. A person settles it, and the answer says which fact it is
    // so a caller's log and its copy can be true.
    list.mockResolvedValue({ data: [{ id: "re_part", status: "succeeded", amount: 2000, metadata: { orderId: "order-9" } }] });
    expect(await refundAlreadyIssued({ ...order, total: 50 })).toBe("partial");
    expect(create).not.toHaveBeenCalled();
  });

  it("answers not-issued when the provider has no refund at all", async () => {
    list.mockResolvedValue({ data: [] });
    expect(await refundAlreadyIssued(order)).toBe("not-issued");
    expect(create).not.toHaveBeenCalled();
  });

  it("issues nothing when the caller only wants to know, and says nothing was issued", async () => {
    // The admin settle route asks with repair: false. With the repair left on, a
    // click that was recording a hand payout issued a real refund through Stripe
    // and wrote no ledger row - the money moved and nothing recorded it.
    list.mockResolvedValue({ data: [{ id: "re_1", status: "cancelled", amount: 12345 }] });
    expect(await refundAlreadyIssued({ ...order, total: 500 }, { repair: false })).toBe("not-issued");
    expect(create).not.toHaveBeenCalled();

    // The job's own question still repairs: that is how a refund whose every
    // attempt failed gets sent.
    expect(await refundAlreadyIssued({ ...order, total: 500 })).toBe("issued");
    expect(create).toHaveBeenCalledTimes(1);
  });

  it("retries with a fresh key, scoped to the order's share, when every attempt failed", async () => {
    list.mockResolvedValue({ data: [{ id: "re_1", status: "failed" }] });
    expect(await refundAlreadyIssued({ ...order, total: 25 })).toBe("issued");
    // The whole intent is never refunded here: other orders may share it.
    expect(create).toHaveBeenCalledWith(
      {
        payment_intent: "pi_9",
        amount: 2500,
        reverse_transfer: true,
        refund_application_fee: true,
        metadata: { orderId: "order-9" },
      },
      { idempotencyKey: "order-refund-repair-order-9-1" },
    );
  });

  it("refuses to guess when the order's share is unknown", async () => {
    list.mockResolvedValue({ data: [{ id: "re_1", status: "failed" }] });
    expect(await refundAlreadyIssued(order)).toBe("unattributable");
    expect(create).not.toHaveBeenCalled();
  });

  it("says the provider could not be read when the read fails, which is not 'no refund'", async () => {
    // The row this replaces: a Stripe outage answered null, the same value as
    // "cannot attribute". A caller cannot tell "I could not ask" from an answer,
    // and the next one to read "not true" as "no refund" pays a buyer twice.
    list.mockRejectedValueOnce(new Error("provider down"));
    expect(await refundAlreadyIssued(order)).toBe("provider-unreadable");
    expect(create).not.toHaveBeenCalled();
  });

  it("says the provider could not be read when the repair attempt's answer is lost", async () => {
    // The repair may have reached the provider before its answer was lost, so
    // nobody knows whether money moved. That is not "not-issued".
    list.mockResolvedValue({ data: [{ id: "re_1", status: "failed" }] });
    create.mockRejectedValueOnce(new Error("still down"));
    expect(await refundAlreadyIssued({ ...order, total: 25 })).toBe("provider-unreadable");
  });
});

// A provider that refuses the request and a provider that cannot be reached are
// not the same fact: the first ends with a person sending the money, the second
// ends when the provider is reachable again. Both used to be thrown away, so the
// queue could not tell them apart and nothing left a line.
describe("a provider failure the next sweep cannot fix", () => {
  const order = { id: "order-1", paymentMethod: "Credit Card", paymentIntentId: "pi_1", total: 10 };

  it("answers provider-refused when Stripe rejects the read, and logs it against the order", async () => {
    list.mockRejectedValueOnce(
      Object.assign(new Error("No such payment_intent: pi_1"), {
        type: "StripeInvalidRequestError",
        statusCode: 400,
      }),
    );

    expect(await refundAlreadyIssued(order)).toBe("provider-refused");
    expect(create).not.toHaveBeenCalled();
    expect(mockLogLines.some((line) => line.includes("order-1") && line.includes("permanent"))).toBe(true);
  });

  it("answers provider-unreadable for a dropped connection, and logs it as retryable", async () => {
    list.mockRejectedValueOnce(
      Object.assign(new Error("socket hang up"), { type: "StripeConnectionError" }),
    );

    expect(await refundAlreadyIssued(order)).toBe("provider-unreadable");
    expect(mockLogLines.some((line) => line.includes("order-1") && line.includes("retryable"))).toBe(true);
  });

  it("answers provider-refused when the repair attempt itself is rejected", async () => {
    list.mockResolvedValue({ data: [{ id: "re_1", status: "failed" }] });
    create.mockRejectedValueOnce(
      Object.assign(new Error("Amount must be at least 50 cents"), {
        type: "StripeInvalidRequestError",
        statusCode: 400,
      }),
    );

    expect(await refundAlreadyIssued({ ...order, total: 25 })).toBe("provider-refused");
    expect(mockLogLines.some((line) => line.includes("order-1") && line.includes("permanent"))).toBe(true);
  });

  it("still answers unknown when the state read is refused, and says which failure it was", async () => {
    // This one answers what the provider holds, so a failed read is "unknown"
    // whatever the class. The class still belongs in the log: a refused request
    // and an outage send whoever reads it to different places.
    list.mockRejectedValueOnce(
      Object.assign(new Error("No such payment_intent: pi_1"), {
        type: "StripeInvalidRequestError",
        statusCode: 400,
      }),
    );

    expect(await refundStateAtProvider(order)).toBe("unknown");
    expect(mockLogLines.some((line) => line.includes("order-1") && line.includes("permanent"))).toBe(true);
  });
});
