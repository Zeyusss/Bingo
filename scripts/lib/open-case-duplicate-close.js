// Closing a duplicate open case, for the two callers that need it: the deploy script that
// creates the one-open-case index (scripts/create-open-case-index.mjs) and the order service's
// decision path, which re-exports it beside `decideCase`.
//
// Why a close and not a delete: a duplicate can be a case the buyer opened themselves, and
// deleting it turns their own case page into a 404. Why not `decideCase`: a decision writes an
// outcome, tells the buyer their case was decided, and - for `no_refund` - completes the order
// and pays the seller. A duplicate was never reviewed and the order it sits on is still held by
// the case that is kept, so none of those effects are true of it.
//
// What it writes: the status, the reason, and one `case_events` row naming the kept case. The
// event is the audit trail, so nothing is copied to an archive collection first - the row stays,
// and the event says why it is closed and which case carries the question.
//
// Money, because the canonical rule turns on it and it is read from two places on purpose:
// an order is moneyed when `orders.refundOwedMinor` is above zero (order-level), or when any
// case on that order has `fundsFrozenAt` set (case-level). There is no case-level
// `refundOwedMinor` and a reader should not go looking for one.

/**
 * The fields the collapse reads, named once so a case can hold them against the model.
 *
 * It is exported for that reason and not for reuse: the stub client a unit case drives ignores the
 * select entirely, so a field that does not exist on `order_cases` passes every unit case and every
 * typecheck (this file is JavaScript) and fails on the first real call with a
 * `PrismaClientValidationError`. That is exactly what `createdAt` did here - the model has
 * `openedAt` and no `createdAt` at all - so the keys are checkable against `prisma/schema.prisma`
 * and a case does check them.
 */
const OPEN_CASE_SELECT = {
  id: true,
  status: true,
  openedAt: true,
  fundsFrozenAt: true,
};

/** The statuses the one-open-case index covers. A case in either can block the index. */
const OPEN_STATUSES = ["open", "awaiting_seller"];

/** What a closed-by-collapse row records, so a reader can tell it from a decided close. */
const DUPLICATE_CLOSE_REASON = "duplicate";

const isOpen = (row) => OPEN_STATUSES.includes(String(row?.status ?? ""));

/**
 * The cases that hold money, by order id, read the two ways the money fact actually exists.
 *
 * `cases` is every open case in the group, `order` is the order they belong to. One arm is the
 * order's own `refundOwedMinor`; the other is a case's `fundsFrozenAt`. Both are money on the
 * order, so a group where either is set is moneyed whatever else is true of it.
 */
const moneyedCaseIds = (group, order) => {
  const orderOwed = Number(order?.refundOwedMinor ?? 0) > 0;
  const frozen = group.filter((row) => Boolean(row?.fundsFrozenAt));
  if (frozen.length > 0) return frozen.map((row) => String(row.id));
  // No case carries the freeze, so the order-level figure speaks for the group: every case in
  // it is "holding money" in the sense the rule cares about, which makes more than one of them
  // moneyed and the group a refusal.
  return orderOwed ? group.map((row) => String(row.id)) : [];
};

/**
 * Which case in a group is kept, or a refusal when the rule cannot choose.
 *
 * Three arms, exactly: one moneyed case wins whatever its age; with none moneyed the earliest
 * `openedAt` wins, with the ObjectId as the tie-break because two rows can share a millisecond and
 * the ObjectId is write order; with more than one moneyed the script does not choose - two cases
 * holding money on one order is a person's decision, not a script's.
 */
const canonicalCaseFor = (group, order) => {
  if (group.length < 2) return { ok: true, keepId: group[0] ? String(group[0].id) : null, removeIds: [] };
  const moneyed = moneyedCaseIds(group, order);
  if (moneyed.length > 1) {
    return { ok: false, reason: "more_than_one_holds_money", moneyed };
  }
  const keep =
    moneyed.length === 1
      ? group.find((row) => String(row.id) === moneyed[0])
      : [...group].sort((a, b) => {
          const at = new Date(a.openedAt).getTime();
          const bt = new Date(b.openedAt).getTime();
          if (at !== bt) return at - bt;
          // The ObjectId is write order, and it is the only tie-break there is: `openedAt` is
          // non-null with a default on this model, so there is no row that predates it and no
          // creation time to fall back to.
          return String(a.id) < String(b.id) ? -1 : String(a.id) > String(b.id) ? 1 : 0;
        })[0];
  return {
    ok: true,
    keepId: String(keep.id),
    removeIds: group.filter((row) => String(row.id) !== String(keep.id)).map((row) => String(row.id)),
  };
};

/**
 * Close every open case on `orderId` except the canonical one.
 *
 * Idempotent per case: a case already closed answers `alreadyClosed`, so a second run of the
 * deploy script collapses nothing. `client` is a Prisma client - passed in rather than imported
 * so a case can drive this without a database.
 */
const closeDuplicatesOnOrder = async (client, orderId, options = {}) => {
  const now = options.now ?? new Date();
  const group = await client.order_cases.findMany({
    where: { orderId: String(orderId), status: { in: OPEN_STATUSES } },
    select: OPEN_CASE_SELECT,
  });
  if (group.length < 2) return { ok: true, keptCaseId: group[0] ? String(group[0].id) : null, closed: [] };

  const order = await client.orders.findUnique({
    where: { id: String(orderId) },
    select: { id: true, refundOwedMinor: true },
  });
  const canonical = canonicalCaseFor(group, order);
  if (!canonical.ok) {
    return { ok: false, reason: canonical.reason, orderId: String(orderId), moneyed: canonical.moneyed };
  }

  const closed = [];
  for (const caseId of canonical.removeIds) {
    const result = await closeDuplicateCase(client, { caseId, keptCaseId: canonical.keepId, now });
    closed.push({ caseId, ...result });
    if (!result.ok) continue;
    // The pointer is the collapse's own mess, so it is moved here rather than left to the sweep.
    //
    // `orders.openCaseId` can name the case that just lost. The sweep follows that pointer
    // (case-sweep.job.ts:543), sees a case that is not open, calls the release (:548), and the
    // release clears the order's mark because the pointer still names the closed case
    // (orderMarkClearWhere, case-order-filters.ts:31-34, matching openCaseId === caseId). Measured
    // on a replica set: the order ends with fundsFrozenAt null and openCaseId null while the kept
    // case is still open and still frozen - and every refund, cancel and reconciliation path reads
    // that field.
    //
    // Conditional on the old value on purpose: a concurrent reopen that already moved the pointer
    // is not overwritten by a collapse that was working from a stale read.
    await client.orders.updateMany({
      where: { id: String(orderId), openCaseId: caseId },
      data: { openCaseId: canonical.keepId },
    });
  }
  return { ok: true, keptCaseId: canonical.keepId, closed };
};

/**
 * Close one case as a duplicate of another. The status, the reason, and the event.
 *
 * A case that is not open is refused rather than closed: a decided case has an outcome and a
 * buyer who was told about it, and a second writer of `closed` over it would hide the decision.
 */
const closeDuplicateCase = async (client, input) => {
  const now = input.now ?? new Date();
  const existing = await client.order_cases.findUnique({ where: { id: String(input.caseId) } });
  if (!existing) return { ok: false, reason: "not_found" };
  // Reachable only through a direct call: closeDuplicatesOnOrder only ever names cases its own
  // group query returned, and that query selects the open statuses, so a closed row cannot reach
  // it from the deploy script. A caller that has an id from somewhere else - a person rerunning a
  // half-finished collapse by case id - is the arm this is for, and the spec exercises it directly.
  if (String(existing.status) === "closed") return { ok: true, alreadyClosed: true };
  if (!isOpen(existing)) return { ok: false, reason: "not_open", status: String(existing.status) };

  await client.order_cases.update({
    where: { id: String(input.caseId) },
    data: {
      status: "closed",
      closeReason: DUPLICATE_CLOSE_REASON,
      updatedAt: now,
    },
  });
  await client.case_events.create({
    data: {
      caseId: String(input.caseId),
      at: now,
      actorType: input.actorType ?? "system",
      actorId: input.actorId ?? null,
      kind: "closed",
      fromStatus: String(existing.status),
      toStatus: "closed",
      reasonCode: DUPLICATE_CLOSE_REASON,
      note: `closed as a duplicate: case ${input.keptCaseId} on this order is the one that carries the question`,
      metadata: { keptCaseId: String(input.keptCaseId) },
    },
  });
  return { ok: true, alreadyClosed: false, keptCaseId: String(input.keptCaseId) };
};

module.exports = {
  OPEN_STATUSES,
  OPEN_CASE_SELECT,
  DUPLICATE_CLOSE_REASON,
  isOpen,
  moneyedCaseIds,
  canonicalCaseFor,
  closeDuplicatesOnOrder,
  closeDuplicateCase,
};
