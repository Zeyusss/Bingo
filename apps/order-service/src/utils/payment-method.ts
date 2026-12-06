// Re-exported from the shared package. The order service writes the label, the
// refund path and the payment-success page read it, and a second copy of the
// test is how a "Cash-on-Delivery" row gets treated as a card order in one place
// and a cash order in another. One definition, in packages/utils/payment-method.ts.
export { isCashOnDelivery, CASH_ON_DELIVERY } from "@packages/utils/payment-method";
