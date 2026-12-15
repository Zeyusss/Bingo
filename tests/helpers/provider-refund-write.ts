// The provider-confirmed refund writer, as the unit specs want to call it.
//
// The writer answers with a union: a write that landed, or a refusal when the row already carries one
// of the refunds this write would count as failed. Every case that is not about the refusal wants the
// write and wants a refusal to fail loudly, rather than to be read as a write whose fields are absent.
//
// It lived in two spec files as two identical copies, which is how a helper drifts: a fix in one is a
// fix in half the call sites. It lives here once, and `provider-refund-write-helper.spec.ts` pins the
// behaviour that both call sites depend on - that a refusal throws - so the assumption is a fact rather
// than a shared hope.
import { providerRefundWrite as providerRefundWriteRaw } from "../../apps/order-service/src/utils/reconciliation-refund-write";

export type LandedWrite = Extract<ReturnType<typeof providerRefundWriteRaw>, { recordsMoney: boolean }>;

export const providerRefundWrite = (input: Parameters<typeof providerRefundWriteRaw>[0]): LandedWrite => {
  const write = providerRefundWriteRaw(input);
  // `"refused" in write` narrows because the refusal arm has no `recordsMoney` and the landed arms do.
  // That is a property of the writer's return type today, not of this line: a refusal arm that grew a
  // `recordsMoney` field, or a writer that returned a promise, would make this check false and let the
  // refusal through as a landed write with undefined fields. The spec beside this file pins the arm
  // that makes it true.
  if ("refused" in write) throw new Error(`expected a landed write, got a refusal (${write.refused})`);
  return write;
};
