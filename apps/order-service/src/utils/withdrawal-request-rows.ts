// The withdrawal request reads that decide how much a seller may still ask for, and which request
// already carries a rail's reference.
//
// `withdrawal_requests.shopId` is `@db.ObjectId`, and Prisma casts every 24-hex string it is handed
// to an ObjectId before sending the filter; MongoDB compares types as well as values. A request
// holding the plain string - a hand seed, a restore or a one-off script writes it - therefore
// matched neither read, and both answers are money. The pending rows are subtracted from what the
// wallet offers, so a request this read cannot see is offered again: measured on a real server, a
// shop with 5,000 of credits and 4,000 of pending requests (3,000 of it string-keyed) answered
// available 4,000 and pending 1,000, where the truth is available 1,000 and pending 4,000. And the
// guard that stops two requests carrying one rail reference could not see the other request, so the
// same reference could be sent twice.
//
// Both reads go through `aggregateRaw` with `orderIdEitherType(shopId)`, the idiom this service
// already uses on order_cases and order_events. A reply that is not a list of rows throws rather
// than answering "no requests": an empty list is a figure here.
import { orderIdEitherType, parseMongoValue } from "./order-case-rows";

const rowsFromRaw = (raw: unknown, what: string): Array<Record<string, any>> => {
  if (!Array.isArray(raw)) throw new Error(`${what}: the database reply was not a list of rows`);
  return (raw as any[]).map((row) => parseMongoValue(row) as Record<string, any>);
};

/** The requests of one shop in the states the caps count, whichever way their `shopId` is stored. */
export const pendingRequestRowsFor = async (
  client: any,
  shopId: string,
  statuses: readonly string[],
): Promise<Array<{ id: string; status: string; amountMinor: unknown; requestedAt: unknown }>> =>
  rowsFromRaw(
    await client.withdrawal_requests.aggregateRaw({
      pipeline: [
        { $match: { shopId: orderIdEitherType(shopId), status: { $in: [...statuses] } } },
        // `requestedAt` is projected because the wallet's statement line carries it: the line is
        // merged with the ledger's rows by date, so a row that arrives without one sorts below every
        // dated row and a page of fifty drops it. The amount and the status alone are enough for the
        // subtraction; the date is what makes the line visible.
        { $project: { status: 1, amountMinor: 1, requestedAt: 1 } },
      ],
    }),
    `pending withdrawals for shop ${shopId}`,
  ).map((row) => ({
    id: String(row._id ?? ""),
    status: String(row.status ?? ""),
    // The stored value, read by the statement line as the date it shows: the request's own time,
    // not the read's.
    requestedAt: row.requestedAt as unknown,
    // The stored value, not a number: `rowAmountMinor` refuses a row whose amount was not read,
    // and a helper that answered 0 for it would let a payout commit against money nobody counted.
    amountMinor: row.amountMinor as unknown,
  }));

/** The other request of this shop already carrying the rail's reference, or null. */
export const rivalRequestFor = async (
  client: any,
  shopId: string,
  reference: string,
  requestId: string,
): Promise<{ id: string; payoutAt: Date | null } | null> => {
  const rows = rowsFromRaw(
    await client.withdrawal_requests.aggregateRaw({
      pipeline: [
        { $match: { shopId: orderIdEitherType(shopId), payoutReference: reference } },
        { $project: { payoutAt: 1 } },
      ],
    }),
    `the reference ${reference} on shop ${shopId}`,
  );
  // The request being paid carries its own reference at this point, so it is excluded here rather
  // than in the match: its own `_id` can be either form too, and an exclusion that spelled one form
  // would leave the row in and refuse every payout.
  const rival = rows.find((row) => String(row._id ?? "") !== String(requestId));
  if (!rival) return null;
  return { id: String(rival._id ?? ""), payoutAt: (rival.payoutAt ?? null) as Date | null };
};

/** A shop's own request history, newest first, whichever way its `shopId` is stored. */
export const requestHistoryFor = async (
  client: any,
  shopId: string,
  limit: number,
): Promise<Array<Record<string, any>>> => {
  const rows = rowsFromRaw(
    await client.withdrawal_requests.aggregateRaw({
      pipeline: [
        { $match: { shopId: orderIdEitherType(shopId) } },
        { $sort: { requestedAt: -1 } },
        { $limit: limit },
        // Named rather than left out, so this read decodes what the screen prints and nothing
        // else. Without a `$project` the driver returns the whole document and `parseMongoValue`
        // walks every field of it: safe while the model is all scalars, and a throw on the
        // seller's own history the day a `Json` or `Bytes` column joins it. The list is
        // `withdrawalView` in withdrawals.ts, field for field.
        {
          $project: {
            _id: 1,
            amountMinor: 1,
            currency: 1,
            methodType: 1,
            methodMasked: 1,
            status: 1,
            requestedAt: 1,
            decidedAt: 1,
            decisionNote: 1,
            settledMinor: 1,
            payRefusedAt: 1,
            payRefusedAvailableMinor: 1,
            payRefusedSettledMinor: 1,
            settlementExpectation: 1,
            payoutReference: 1,
            settledAt: 1,
          },
        },
      ],
    }),
    `the withdrawal history of shop ${shopId}`,
  );
  // `withdrawal_requests.id` is `@map("_id")`, so a stored document carries `_id` and no `id`.
  return rows.map((row) => ({ ...row, id: String(row._id ?? "") }));
};
