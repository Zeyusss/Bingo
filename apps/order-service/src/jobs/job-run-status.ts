// The one rule for what a tracked run records, kept out of the job file so it can be
// tested without a cron wrapper, a lock and a database.
//
// `trackedRun` used to record Success for anything the body returned without throwing.
// That is right for a body that does its work inline, and wrong for one that catches a
// failure per item and carries on: the catch is what stops one bad row aborting the page,
// and it is also what made a run that failed every item read as a healthy one (row 669).
//
// So a body that handles failures itself says how many it handled, and this turns that
// count into a status. It is not the only place: order-notifications.job.ts:541-543 still
// decides the same rule inline, so a change here does not reach that run. A body that
// reports nothing is unchanged: absent is not zero failures, it is no claim, and the ten
// jobs that return no count keep the answer they had.
export type JobRunOutcome = { details?: Record<string, unknown>; skipped?: boolean; failed?: number };

export const jobRunStatusOf = (outcome: JobRunOutcome): "Success" | "Failed" =>
  (outcome.failed ?? 0) > 0 ? "Failed" : "Success";
