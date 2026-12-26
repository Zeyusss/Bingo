// A refund is sent by the cancellation route and by a case decision on their own
// authority, and neither used to ask the provider whether this order's money was
// already back. A person who refunds in the provider's dashboard stamps no order
// id on it, so nothing on the order record says it happened: the send went out
// under order-refund-<id>, a key the hand refund never used, and the buyer was
// paid twice for one order.
const create = jest.fn().mockResolvedValue({ id: "re_1", status: "succeeded" });
const list = jest.fn();
const retrieve = jest.fn();
jest.mock("stripe", () => class StripeMock { refunds = { create, list }; paymentIntents = { retrieve }; }, { virtual: true });

jest.mock("@packages/libs/logs/structured-logger", () => ({
  __esModule: true,
  createLogger: () => ({ info: () => {}, warning: () => {}, error: () => {} }),
}));

import { processRefund } from "../../apps/order-service/src/utils/processRefund";
import { stripeProvider } from "../../apps/order-service/src/utils/payment-provider";

const order = { id: "order-1", paymentMethod: "Credit Card", paymentIntentId: "pi_1", total: 100 };

beforeEach(() => {
  create.mockClear();
  list.mockReset();
  retrieve.mockReset();
  retrieve.mockResolvedValue({ transfer_data: { destination: "acct_1" }, application_fee_amount: 100 });
});

it("does not send a second refund over a hand refund the dashboard left without an order id", async () => {
  // 500 EGP intent, a 100 EGP order on it, and a person refunded the whole
  // intent from the dashboard: live, paid out, and carrying no order id.
  list.mockResolvedValue({
    data: [{ id: "re_hand", amount: 50000, status: "succeeded", metadata: {} }],
  });

  const result = await processRefund(order);

  expect(create).not.toHaveBeenCalled();
  expect(result.refunded).toBe(false);
  // Not attributed to this order, so no machine may settle it: a person does.
  expect(result.pending).toBe(false);
  expect(result.manual).toBe(true);
});

it("does not send a second refund over a hand refund of exactly this order's share", async () => {
  // The same dashboard refund, but for exactly the order's own amount: the
  // legacy amount match attributes it, and the answer is "issued" - pending, so
  // the sweep confirms whether it paid out, and nothing is sent here.
  list.mockResolvedValue({
    data: [{ id: "re_hand", amount: 10000, status: "succeeded", metadata: {} }],
  });

  const result = await processRefund(order);

  expect(create).not.toHaveBeenCalled();
  expect(result.refunded).toBe(false);
  expect(result.pending).toBe(true);
});

it("does not send a second refund when the provider already holds this order's own refund", async () => {
  list.mockResolvedValue({
    data: [{ id: "re_1", amount: 10000, status: "succeeded", metadata: { orderId: "order-1" } }],
  });

  const result = await processRefund(order);

  expect(create).not.toHaveBeenCalled();
  expect(result.refunded).toBe(false);
  expect(result.pending).toBe(true);
});

it("sends nothing when the provider cannot be read, because nothing is known", async () => {
  list.mockRejectedValue(Object.assign(new Error("rate limited"), { type: "StripeRateLimitError" }));

  const result = await processRefund(order);

  expect(create).not.toHaveBeenCalled();
  expect(result.refunded).toBe(false);
  // Manual, not pending. Pending already means the provider holds this refund and is
  // settling it; this answer means nobody read the provider. The difference is not
  // wording: a case decision records "pending" as money moved and commits, while
  // "manual" leaves the decision open with a person to settle it.
  expect(result.pending).toBe(false);
  expect(result.manual).toBe(true);
});

it("still sends the ordinary refund when the provider holds nothing for this order", async () => {
  list.mockResolvedValue({ data: [] });

  const result = await processRefund(order);

  expect(create).toHaveBeenCalledTimes(1);
  expect(create.mock.calls[0][1]).toEqual({ idempotencyKey: "pending-request:order-1:pi_1:10000:0" });
  expect(result.refunded).toBe(true);
});

it("does not send a smaller partial refund when that exact amount is already back", async () => {
  // A case decision paying 60 of a 100 order, over a hand refund of exactly 60
  // from the dashboard. The question is asked about the amount being sent, so the
  // legacy amount match attributes it and nothing is sent.
  list.mockResolvedValue({
    data: [{ id: "re_hand", amount: 6000, status: "succeeded", metadata: {} }],
  });

  const result = await processRefund(order, { amountMinor: 6000, idempotencyKey: "case-1-refund" });

  expect(create).not.toHaveBeenCalled();
  expect(result.refunded).toBe(false);
  expect(result.pending).toBe(true);
});

it("still sends a smaller partial refund when the provider holds nothing for it", async () => {
  // The ordinary partial send: a deliberately smaller amount, nothing at the
  // provider, so the answer is "not-issued" and the send goes ahead as before.
  list.mockResolvedValue({ data: [] });

  const result = await processRefund(order, { amountMinor: 6000, idempotencyKey: "case-1-refund" });

  expect(create).toHaveBeenCalledTimes(1);
  expect(create.mock.calls[0][1]).toEqual({ idempotencyKey: "case-1-refund" });
  expect(result.refunded).toBe(true);
});

it("refuses a smaller partial refund when a different amount is already out for this order", async () => {
  // 40 is back on this order and the decision sends 60. The check cannot tell
  // that the two add up to the share, so it does what every other unanswerable
  // shape does: a person settles it, and nothing is sent.
  list.mockResolvedValue({
    data: [{ id: "re_1", amount: 4000, status: "succeeded", metadata: { orderId: "order-1" } }],
  });

  const result = await processRefund(order, { amountMinor: 6000, idempotencyKey: "case-1-refund" });

  expect(create).not.toHaveBeenCalled();
  expect(result.refunded).toBe(false);
  expect(result.pending).toBe(false);
  expect(result.manual).toBe(true);
});

it("does not list the intent again when the caller says it already asked", async () => {
  const result = await processRefund(order, { providerChecked: true });

  expect(list).not.toHaveBeenCalled();
  expect(create).toHaveBeenCalledTimes(1);
  expect(result.refunded).toBe(true);
});

it("does not send when a case decision refunds the whole order over a hand refund at the provider", async () => {
  // The ordinary full-order case decision: it names its amount, and that amount
  // is the whole share. The exemption for partial sends must not cover it - this
  // is the caller whose key a dashboard hand refund never used.
  list.mockResolvedValue({
    data: [{ id: "re_hand", amount: 10000, status: "succeeded", metadata: {} }],
  });

  const result = await stripeProvider.refund({
    order: { id: "order-1", paymentMethod: "Credit Card", paymentIntentId: "pi_1", total: 100 },
    amountMinor: 10000,
    idempotencyKey: "case-refund-case-1",
  });

  expect(create).not.toHaveBeenCalled();
  expect(result.refunded).toBe(false);
  expect(result.pending).toBe(true);
});

it("answers the case decision manual, not failed, when the provider's refund cannot be attributed", async () => {
  // 500 EGP on the intent, 100 EGP order, and a person refunded the whole intent
  // from the dashboard. Nothing may be sent, and the decision has to read this as
  // a person's job: recorded as "failed" it offers a retry that answers the same.
  list.mockResolvedValue({
    data: [{ id: "re_hand", amount: 50000, status: "succeeded", metadata: {} }],
  });

  const result = await stripeProvider.refund({
    order: { id: "order-1", paymentMethod: "Credit Card", paymentIntentId: "pi_1", total: 100 },
    amountMinor: 10000,
    idempotencyKey: "case-refund-case-1",
  });

  expect(create).not.toHaveBeenCalled();
  expect(result.refunded).toBe(false);
  expect(result.pending).toBe(false);
  expect(result.manual).toBe(true);
});

it("carries the manual answer out of the provider wrapper", async () => {
  // A card order with no payment intent: processRefund says a person has to send
  // it, and the wrapper used to drop that, so the case recorded a failure.
  const result = await stripeProvider.refund({
    order: { id: "order-1", paymentMethod: "Credit Card", paymentIntentId: null, total: 100 },
    amountMinor: 10000,
    idempotencyKey: "case-refund-case-1",
  });

  expect(create).not.toHaveBeenCalled();
  expect(result.manual).toBe(true);
});

it("asks the provider nothing for a cash order, because no provider holds its money", async () => {
  // The intent is present on purpose. Without it the order stops at the
  // no-payment-intent return instead, and deleting the cash return would leave
  // this green; with it, a deleted cash return reaches the send, because
  // refundAlreadyIssued answers "not-issued" for cash without asking anyone.
  const result = await processRefund({
    id: "order-1",
    paymentMethod: "Cash on Delivery",
    paymentIntentId: "pi_cash",
    total: 100,
  });

  expect(list).not.toHaveBeenCalled();
  expect(create).not.toHaveBeenCalled();
  expect(result.refunded).toBe(false);
});

it("asks the provider nothing for a paymob order, for the same reason", async () => {
  const result = await processRefund({
    id: "order-1",
    paymentMethod: "Paymob",
    paymentIntentId: "pi_1",
    total: 100,
  });

  expect(list).not.toHaveBeenCalled();
  expect(create).not.toHaveBeenCalled();
  expect(result.manual).toBe(true);
});

describe("the marker a thrown provider answer carries", () => {
  beforeEach(() => {
    // No live refund on the intent, so the send goes out and the answer is what this file is about.
    list.mockResolvedValue({ data: [] });
  });

  it("marks failed and canceled as refusals, and nothing else", async () => {
    create.mockResolvedValueOnce({ id: "re_f", status: "failed" });
    await expect(processRefund(order)).rejects.toMatchObject({ providerRefusal: "failed" });

    create.mockResolvedValueOnce({ id: "re_c", status: "canceled" });
    await expect(processRefund(order)).rejects.toMatchObject({ providerRefusal: "cancelled" });
  });

  it("carries no marker for a status this build does not know, because that is not an answer", async () => {
    // `"failed"` used to be stamped on every status that was not succeeded, pending, requires_action
    // or canceled - including none at all. A caller reading that marker records a refusal for a
    // refund the provider may have taken, and since a refusal parks the row out of the sweep, that
    // would park a row whose money may have moved.
    create.mockResolvedValueOnce({ id: "re_x", status: "weird_new_status" });
    const unknown = await processRefund(order).catch((error) => error);
    expect(unknown).toBeInstanceOf(Error);
    expect(unknown.providerRefusal).toBeUndefined();
    expect(String(unknown.message)).toContain("weird_new_status");

    create.mockResolvedValueOnce({ id: "re_n" });
    const absent = await processRefund(order).catch((error) => error);
    expect(absent).toBeInstanceOf(Error);
    expect(absent.providerRefusal).toBeUndefined();
    expect(String(absent.message)).toContain("(no status)");
  });
});
