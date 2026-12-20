import type { Prisma } from "@prisma/client";
// The incident a person owes an answer on when the case sweep cannot read a document.
//
// The sweep names the documents it could not convert, and until this module the only trace was a
// log line and a red run: one unreadable `order_cases` document kept `case_sweep` non-success every
// fifteen minutes with nobody told and nothing to repair. This is the record that a person is
// owed, and the notice that tells them, written together.
//
// The contract is one notice per unresolved case, not one per field. `field` and `step` are
// diagnostics stored on the row, not parts of its identity: a case that is unreadable on a second
// field finds the incident already open and writes nothing, so the row keeps the diagnostics of the
// discovery that opened it rather than the latest. Refreshing them on a second discovery belongs to
// the operator cut, which is the first thing that will display them.
//
// Identity is (caseId, repairEventId). `repairEventId` is the `case_events` row of the last
// verified repair on that case, or "none" when it has never been repaired, so a break after a
// repair is a new incident and every resolved incident stays in history untouched. There is no
// counter: two sweeps racing on the same break compute the same key, and the unique index decides
// which insert won.
//
// A stale observation must not open a false recurrence. The page read happens before any of this,
// so a repair that lands in between would otherwise look like a new break keyed on the repair that
// just happened. The guard is a fresh conversion attempt at insert time: the incident is only
// written if the document still fails to convert now, which is evidence from after the repair
// rather than an older reading of the page.
import { adminRecipient } from "@packages/libs/notify/admins";
import { unset } from "@packages/libs/mongo/unset";
import { isWriteConflict } from "@packages/utils/write-conflict";
import { createLogger } from "@packages/libs/logs/structured-logger";
import { isConversionFailure } from "./conversion-failure";

const logger = createLogger("order-service");

/**
 * Whether an incident tells an admin about itself.
 *
 * Off, and that is the state this cut lands in. The record and the once-only guarantee are the
 * parts that can be proven here; the message is not, because no page can display an incident yet,
 * so a notice would send a person to a run's details and nothing they can act on. Turning this on
 * belongs to the operator screen's row, not this one.
 */
export const SEND_NOTICES = false;

/** The `case_events` kind a verified repair is recorded under. */
export const REPAIR_EVENT_KIND = "repaired";

/** The generation a case carries before any repair: never repaired, or repaired before this row existed. */
export const NO_REPAIR = "none";

export type UnreadableObservation = {
  caseId: string;
  field: string;
  // One per page the sweep reads. `overdue` is the fourth pass's: a decided case whose hand
  // payout nothing has recorded.
  step: "due" | "answered" | "overdue" | "freeze";
};

export type IncidentOutcome =
  | { caseId: string; status: "opened" }
  | { caseId: string; status: "already_open" }
  | { caseId: string; status: "no_longer_unreadable" }
  // A verified repair landed after this observation was taken, so the break it describes is
  // already answered for. Nothing is written and nobody is told.
  | { caseId: string; status: "repaired_during_alert" }
  | { caseId: string; status: "failed"; error: string };

export type IncidentRun = {
  opened: string[];
  alreadyOpen: string[];
  noLongerUnreadable: string[];
  repairedDuringAlert: string[];
  failed: Array<{ caseId: string; error: string }>;
};

export const emptyIncidentRun = (): IncidentRun => ({
  opened: [],
  alreadyOpen: [],
  noLongerUnreadable: [],
  repairedDuringAlert: [],
  failed: [],
});

/**
 * Whether the once-only guarantee is actually in the database.
 *
 * The uniqueness is the index, not the schema file: a collection where `prisma db push` never ran
 * accepts a second row with the same key and the notice would go twice. So the alert path asks the
 * database, once per run, and refuses to write when the answer is no. It does not throw: a run that
 * cannot alert still has a page to sweep, and the refusal is recorded where the run reports.
 */
/**
 * What is wrong with the indexes this module needs, or null when they are the exact shapes.
 *
 * Pure, so the shape rules are exercised without a database: an index with extra key columns, a
 * different column order, a partial filter or a sparse flag is a different index, and a probe that
 * accepted one of those would claim a guarantee the database does not provide. `incidentIndexReady`
 * is the read that feeds it.
 */
export const indexShapeProblem = (indexes: any[]): string | null => {
  const keyShape = (index: any) => {
    const key = index?.key ?? {};
    return Object.keys(key)
      .map((name) => `${name}:${key[name]}`)
      .join(",");
  };
  const exact = (wanted: string, extra: (index: any) => boolean = () => true) =>
    indexes.some(
      (index: any) =>
        keyShape(index) === wanted && !index?.partialFilterExpression && !index?.sparse && extra(index),
    );

  // One rule, because one index carries a guarantee. The scan index the operator cut will need is
  // not required here: nothing in this cut filters on those columns, and requiring it would refuse
  // every alert on a database that has exactly what this code uses.
  return exact("caseId:1,repairEventId:1", (index) => index?.unique === true)
    ? null
    : "the unique index on (caseId, repairEventId) is not in the database in the shape this needs";
};

/**
 * Whether the once-only guarantee is actually in the database.
 *
 * The uniqueness is the index, not the schema file: a collection where `prisma db push` never ran
 * accepts a second row with the same key and the notice would go twice. So the alert path asks the
 * database, once per run, and refuses to write when the answer is no. It does not throw: a run that
 * cannot alert still has a page to sweep, and the refusal is recorded where the run reports.
 */
export const incidentIndexReady = async (db: any): Promise<{ ready: boolean; reason?: string }> => {
  try {
    const answer = await db.$runCommandRaw({ listIndexes: "case_unreadable_incidents" });
    const indexes = Array.isArray(answer?.cursor?.firstBatch) ? answer.cursor.firstBatch : [];
    const problem = indexShapeProblem(indexes);
    return problem === null ? { ready: true } : { ready: false, reason: problem };
  } catch (error: any) {
    // A collection that does not exist yet answers with an error too, and that is the same answer
    // for this purpose: there is no index, so there is no guarantee.
    return { ready: false, reason: `the incident collection could not be read: ${error?.message ?? error}` };
  }
};

/**
 * The `case_events` row of the last verified repair on a case, or NO_REPAIR.
 *
 * Read by the case id alone, so it works for a case whose own document will not convert: the
 * events are a collection of their own and nothing here reads the broken row.
 */
/** The newest verified repair on a case, with the time it was written, or null. */
export const latestRepair = async (db: any, caseId: string): Promise<{ id: string; at: Date } | null> => {
  const row = await db.case_events.findFirst({
    where: { caseId, kind: REPAIR_EVENT_KIND },
    orderBy: { at: "desc" },
    select: { id: true, at: true },
  });
  if (!row?.id) return null;
  return { id: String(row.id), at: row.at instanceof Date ? row.at : new Date(row.at) };
};

export const latestRepairEventId = async (db: any, caseId: string): Promise<string> => {
  const row = await latestRepair(db, caseId);
  return row?.id ?? NO_REPAIR;
};

/**
 * Whether the document still fails to convert, asked now rather than remembered from the page read.
 *
 * A full typed read is the test: the corrupt document throws P2032 and a repaired one returns. Any
 * other error is re-thrown, because a database that cannot be reached is not evidence that a case
 * is still broken - the caller records that as a failure instead of opening an incident on it.
 */
export const stillUnreadable = async (db: any, caseId: string): Promise<boolean> => {
  try {
    await db.order_cases.findUnique({ where: { id: caseId } });
    return false;
  } catch (error: any) {
    if (isConversionFailure(error)) return true;
    throw error;
  }
};

/**
 * The order the case belongs to, read without converting the broken document.
 *
 * A targeted select converts only the fields it asks for, which is why the id-only read in
 * `case-page-read.ts` works at all. The notice carries this so a person can open the order.
 */
const orderIdOf = async (db: any, caseId: string): Promise<string | null> => {
  try {
    const row = await db.order_cases.findUnique({ where: { id: caseId }, select: { id: true, orderId: true } });
    return row?.orderId ? String(row.orderId) : null;
  } catch {
    // A reference is worth less than the notice: an unreadable order column must not stop the
    // sentence that says a case needs a person.
    return null;
  }
};

export const noticeOf = (input: { caseId: string; field: string; step: string; orderId: string | null }) => ({
  title: "A case record could not be converted",
  // What the source proves, and nothing more: this pass could not convert the document on that
  // observation. It does not prove the case is unexamined, undecided or unrefunded, so it says none
  // of that, and it sends a person to check the case and the order's hold themselves.
  message:
    `On the ${input.step} pass, the case record ${input.caseId} could not be converted: the stored ` +
    `"${input.field}" does not match the schema${input.orderId ? ` (order ${input.orderId})` : ""}. ` +
    `Verify the case and the order's hold separately before deciding anything.`,
  // No link: the page that will show an incident does not exist yet.
  redirect_link: null,
});

/**
 * Record the incident and send the notice, or do neither.
 *
 * Both writes are one transaction, so there is no window where the notice is durable and the
 * marker is not: either an admin has been told and the incident exists, or the run retries the
 * whole thing. A second insert for the same key is refused by the database (P2002), which is the
 * once-only guarantee, and it is reported as `already_open` rather than as a failure - the other
 * run's notice is the one the person reads.
 */
export const reportUnreadableCase = async (
  input: {
    db: any;
    now: Date;
    runId: string;
    observation: UnreadableObservation;
  },
  deps: {
    indexReady?: boolean;
    notify?: boolean;
    /**
     * Test seam, and only that: it runs after the conversion attempt and before the transaction, so
     * a spec can commit a repair inside that window. Nothing in the sweep passes it.
     */
    beforeInsert?: () => Promise<void>;
  } = {},
): Promise<IncidentOutcome> => {
  const { db, now, runId, observation } = input;
  const { caseId, field, step } = observation;
  // Held outside the try so the duplicate branch reads the row by the key this call actually used,
  // not by a generation re-read after the fact.
  let generation: string | null = null;

  try {
    // The generation is read BEFORE the conversion attempt, and that order is the guard against a
    // false recurrence. A repair that commits after this read cannot change the key, so the worst it
    // can do is make the next line see a readable document and drop the observation. Reading it
    // after the attempt would key the incident on a repair that landed between the two - an incident
    // that looks like a break after a repair nobody observed.
    if (deps.indexReady === false) {
      return {
        caseId,
        status: "failed",
        error: "the incident collection has no unique index, so a notice could be sent twice; nothing was written",
      };
    }
    const repairAtRead = await latestRepair(db, caseId);
    const repairEventId = repairAtRead?.id ?? NO_REPAIR;
    generation = repairEventId;
    if (!(await stillUnreadable(db, caseId))) {
      return { caseId, status: "no_longer_unreadable" };
    }
    if (deps.beforeInsert) await deps.beforeInsert();
    const sending = SEND_NOTICES && deps.notify !== false;
    const orderId = sending ? await orderIdOf(db, caseId) : null;
    const admin = sending ? await adminRecipient(logger, db) : null;
    if (sending && !admin?.id) throw new Error("no admin account to notify");

    const write = () => db.$transaction(async (tx: Prisma.TransactionClient) => {
      // The last thing read before the write, and the one that answers "was this break answered
      // for while we were getting here". A verified repair whose event is NEWER than the
      // observation means the break this row would describe has already been repaired, so the
      // notice would be about a case that is fine. Nothing is written and the run says so.
      //
      // The comparison is against the observation time rather than "is there any repair", because
      // a recurrence is exactly the case where a repair exists and the break came after it.
      // Both the generation and its time are compared. The time says whether a repair is newer than
      // the observation, which is what makes this a superseded observation rather than a break; the
      // generation says whether the key this call computed is still the newest repair, which it is
      // not if one landed between the read above and this transaction.
      const newest = await tx.case_events.findFirst({
        where: { caseId, kind: REPAIR_EVENT_KIND },
        orderBy: { at: "desc" },
        select: { id: true, at: true },
      });
      const newestAt = newest?.at instanceof Date ? newest.at : newest?.at ? new Date(newest.at) : null;
      const superseded = newest?.id
        ? String(newest.id) !== generation || (newestAt !== null && newestAt.getTime() > now.getTime())
        : false;
      if (superseded) return { superseded: true as const };
      const incident = await tx.case_unreadable_incidents.create({
        data: {
          caseId,
          field,
          step,
          repairEventId,
          observedAt: now,
          runId,
        },
        select: { id: true },
      });
      // Sending is off in this cut (SEND_NOTICES), so the transaction writes the incident only. When
      // the operator screen lands, the notice joins this same transaction: either an admin has been
      // told and the record exists, or neither does.
      if (!sending || !admin?.id) return { superseded: false as const, incident };
      await tx.notifications.create({
        data: {
          title: noticeOf({ caseId, field, step, orderId }).title,
          message: noticeOf({ caseId, field, step, orderId }).message,
          creatorId: String(admin.id),
          receiverId: String(admin.id),
          redirect_link: noticeOf({ caseId, field, step, orderId }).redirect_link,
        },
      });
      return { superseded: false as const, incident };
    });

    // One attempt, and no retry loop. A conflict means another run is committing the same key; the
    // row is then asked for directly, and an incident that exists is that run's record. Retrying the
    // transaction was the wrong shape twice over: it made two racing sweeps fight for the same
    // document, and a retried interactive transaction left the server holding a lock the next schema
    // read waited on.
    let supersededByRepair = false;
    try {
      const outcome = await write();
      if (outcome.superseded) supersededByRepair = true;
    } catch (error: any) {
      if (error?.code !== "P2002" && !isWriteConflict(error)) throw error;
      // A duplicate or a lost race: the answer comes from whether the row exists, not from the code.
      const existing = await db.case_unreadable_incidents.findFirst({
        where: { caseId, repairEventId: generation ?? NO_REPAIR },
        select: { id: true },
      });
      if (existing?.id) return { caseId, status: "already_open" };
      return {
        caseId,
        status: "failed",
        error: `the insert was refused (${error?.code ?? "conflict"}) but no incident exists for this case and generation`,
      };
    }
    if (supersededByRepair) {
      logger.info(
        `[case-sweep] run ${runId} did not open an incident for case ${caseId}: a verified repair landed after the observation.`,
      );
      return { caseId, status: "repaired_during_alert" };
    }

    logger.warning(
      `[case-sweep] run ${runId} opened an incident for case ${caseId} (${step} pass, field "${field}")${SEND_NOTICES ? " and told an admin" : "; sending is off, so nobody was told"}.`,
    );
    return { caseId, status: "opened" };
  } catch (error: any) {
    if (error?.code === "P2002") {
      // The code says the insert was refused, not that an incident is there: a refused insert whose
      // key resolves to no row is a failure to alert, and calling it "already open" would hide it.
      try {
        const existing = await db.case_unreadable_incidents.findFirst({
          where: { caseId, repairEventId: generation ?? NO_REPAIR },
          select: { id: true },
        });
        if (existing?.id) return { caseId, status: "already_open" };
      } catch (readError: any) {
        return {
          caseId,
          status: "failed",
          error: `insert refused and the row could not be read: ${readError?.message ?? readError}`,
        };
      }
      return {
        caseId,
        status: "failed",
        error: "the insert was refused as a duplicate but no incident exists for this case and generation",
      };
    }
    return { caseId, status: "failed", error: String(error?.message ?? error) };
  }
};

/** Fold one outcome into the run's counts. */
export const recordIncidentOutcome = (run: IncidentRun, outcome: IncidentOutcome): void => {
  if (outcome.status === "opened") run.opened.push(outcome.caseId);
  else if (outcome.status === "already_open") run.alreadyOpen.push(outcome.caseId);
  else if (outcome.status === "no_longer_unreadable") run.noLongerUnreadable.push(outcome.caseId);
  else if (outcome.status === "repaired_during_alert") run.repairedDuringAlert.push(outcome.caseId);
  else run.failed.push({ caseId: outcome.caseId, error: outcome.error });
};

/**
 * A person's verified repair: the document converts now, and the incident closes on that evidence.
 *
 * The verification is the server's, not the operator's word: the case is read here, and a document
 * that still fails to convert is refused. A sweep that did not encounter the case is never evidence
 * of anything - only this conversion is - so an incident cannot be closed by a limited page.
 *
 * The repair is written as a `case_events` row, which is what a later break keys its new incident
 * on, and the open incident rows are closed in the same transaction. Nothing on the case, the
 * order, a hold or any money is touched.
 */
export const recordVerifiedRepair = async (input: {
  db: any;
  caseId: string;
  adminId: string;
  note: string;
  now?: Date;
}): Promise<{ ok: true; repairEventId: string; closed: number } | { ok: false; reason: string }> => {
  const { db, caseId, adminId, note } = input;
  const now = input.now ?? new Date();

  let row: any;
  try {
    row = await db.order_cases.findUnique({ where: { id: caseId } });
  } catch (error: any) {
    if (!isConversionFailure(error)) return { ok: false, reason: `the case could not be read: ${error?.message ?? error}` };
    row = undefined;
  }
  // A null row is not a repair: there is no document there to have been fixed, and recording one
  // would close an incident on the strength of an id that does not exist.
  if (row === null) return { ok: false, reason: "no case exists with that id, so there is nothing verified to record" };
  if (row === undefined) {
    return { ok: false, reason: "the case still does not convert, so there is nothing verified to record" };
  }
  if (!String(note ?? "").trim()) {
    return { ok: false, reason: "a repair needs a note saying what was done" };
  }

  return db.$transaction(async (tx: Prisma.TransactionClient) => {
    const event = await tx.case_events.create({
      data: {
        caseId,
        at: now,
        actorType: "admin",
        actorId: adminId,
        kind: REPAIR_EVENT_KIND,
        note: String(note).trim().slice(0, 500),
      },
      select: { id: true },
    });
    const closed = await tx.case_unreadable_incidents.updateMany({
      // unset(), not `resolvedAt: null`: a row written by the sweep never had the column, and on
      // Mongo a plain null filter matches only an explicit null - it would close nothing and the
      // repair would look recorded while the incident stayed open.
      where: { caseId, AND: [unset("resolvedAt")] },
      data: { resolvedAt: now, resolvedBy: adminId, resolutionNote: String(note).trim().slice(0, 500) },
    });
    return { ok: true as const, repairEventId: String(event.id), closed: closed?.count ?? 0 };
  });
};
