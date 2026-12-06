// The claim completeOrders makes on an order it is about to complete.
//
// Two conditions, and both matter: the order must still be in a status the
// caller is allowed to complete from, and it must not be waiting for a person.
// A stranded order - paid after its stock was released - is stamped with
// needsReconciliationAt and left in the status it was read in, which is
// pending_payment, exactly what the cash-on-delivery placement claims by
// default. Without the second condition that placement could complete a
// stranded order over its stamp.
//
// The stamp column is optional, so its filter goes through unset(): on Mongo a
// field that was never written is absent, and Prisma does not match a bare
// { field: null } against an absent field. A plain null here would match no
// rows at all and every COD completion would come back "already placed".
import { unset } from "@packages/libs/mongo/unset";

export const claimableOrderWhere = (
  orderId: string,
  claimFromStatuses: string[],
): Record<string, any> => ({
  id: orderId,
  status: { in: claimFromStatuses },
  AND: [unset("needsReconciliationAt")],
});
