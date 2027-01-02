import { Request, Response } from "express";
import {
  readJobHistory,
  getJobRecordFailures,
  getJobStartedAt,
  getLastRunOfSchedule,
  readCronJobSources,
  jobRunOverdue,
  canonicalJobId,
} from "@packages/libs/job-runs";
import { pathParam } from "@packages/middleware/params";

// What a job id is called and how it is described to an operator. Display text
// only: the list of jobs comes from the registry each service publishes at boot
// (row 392), so an id with no entry here still appears - named by its raw id and
// filed under "Undescribed". A job that shows as a raw id is a missing paragraph
// someone will write; a job that shows as nothing is a job that vanished, which
// is the failure this page existed to prevent.
//
// The schedule and the words for it are NOT here. They were, as a hand-typed
// `frequency` beside each entry, and nothing compared that string with the expression the
// service registers: the page read "Every 3 days at 2:00 PM UTC" for a job running
// `0 14 */2 * *`, and a schedule change left the label describing the schedule it used to
// have (row 1457). Both now come from the registration - see the row built below and
// packages/libs/job-schedule-label.
type JobDisplay = {
  name: string;
  description: string;
  category: string;
  // The one sentence that is not a reading of a cron expression, for an id that is not on a
  // schedule at all. Kept here because there is no expression for it to be derived from, and
  // the tree's scan requires that no id with a registration carries one (a hand-typed label
  // on a scheduled job is the defect this file is recovering from).
  frequency?: string;
};

// Exported so the guard reads this map rather than a copy of it: the scan in
// tests/unit/cron-schedule-label.spec.ts holds every id it carries against the registrations
// in the tree, and a copy would agree with itself while the page drifted.
export const JOB_DISPLAY: Record<string, JobDisplay> = {
  // order-service
  order_mark_abandoned: {
    name: "Abandoned Order Sweep",
    description: "Marks unpaid orders abandoned and restores the stock they held",
    category: "Order Lifecycle",
  },
  order_recovery_emails: {
    name: "Abandoned Order Recovery Emails",
    description: "Emails buyers whose order was abandoned before payment",
    category: "Email Marketing",
  },
  order_events_replay: {
    name: "Order State Replay",
    description:
      "Folds every order's event log and fails the run when a status column disagrees with it",
    category: "Order Lifecycle",
  },
  case_photo_sweep: {
    name: "Case Photo Retention Sweep",
    description:
      "Deletes case photos past retention and objects no case row references, holding any case whose order has an open chargeback",
    category: "Data Retention",
  },
  order_confirm_delivered: {
    name: "Delivered Receipt Confirmation",
    description: "Confirms orders the carrier reports delivered and opens the review window",
    category: "Order Lifecycle",
  },
  order_reconcile_refunds: {
    name: "Refund Reconciliation",
    description: "Reconciles refunds against Stripe and finishes any left half-applied",
    category: "Payments",
  },
  order_cleanup_abandoned: {
    name: "Abandoned Order Cleanup",
    description: "Deletes abandoned orders older than the retention window",
    category: "Database Maintenance",
  },
  order_refresh_ratings: {
    name: "Stale Rating Refresh",
    description: "Recomputes product and shop ratings that changed since their last refresh",
    category: "Catalogue",
  },
  order_reconcile_coupon_usage: {
    name: "Coupon Usage Reconciliation",
    description: "Rebuilds coupon usage counts from the orders that actually used them",
    category: "Payments",
  },
  order_reconcile_reserved_stock: {
    name: "Reserved Stock Reconciliation",
    description: "Releases stock reserved by orders that never completed",
    category: "Catalogue",
  },
  order_card_delivery: {
    name: "Paid Card Undelivered Follow-up",
    description: "Finds orders paid by card with no delivery and escalates them",
    category: "Payments",
  },
  case_sweep: {
    name: "Case Sweep",
    description: "Advances open buyer cases whose waiting period has passed",
    category: "Support",
  },
  reconciliation_sweep: {
    name: "Payment Reconciliation Sweep",
    description: "Compares recorded payments with the provider and reports the differences",
    category: "Payments",
  },
  order_notifications: {
    name: "Order Notifications",
    description: "Sends the order status notifications queued since the last run",
    category: "Email Marketing",
  },
  // product-service
  abandoned_cart_daily_reminder: {
    name: "Abandoned Cart Daily Reminders",
    description: "Send daily reminder emails for recently abandoned carts",
    category: "Email Marketing",
  },
  abandoned_cart_followup_reminder: {
    name: "Abandoned Cart Follow-up Reminders",
    description: "Send follow-up reminder emails every 2 days for abandoned carts",
    category: "Email Marketing",
  },
  abandoned_cart_weekly_cleanup: {
    name: "Abandoned Cart Weekly Cleanup",
    description: "Clean up abandoned carts and cart items older than 7 days",
    category: "Database Maintenance",
  },
  abandoned_cart_monthly_cleanup: {
    name: "Abandoned Cart Monthly Deep Cleanup",
    description: "Deep cleanup of carts, cart items and orphaned records older than 30 days",
    category: "Database Maintenance",
  },
  product_deletion_cleanup: {
    name: "Product Deletion Cleanup",
    description: "Permanently delete products marked for deletion after the grace period",
    category: "Database Maintenance",
  },
  // seller-service
  shop_deletion_processing: {
    name: "Shop Deletion Processing",
    description: "Process shop deletions and block associated sellers after the grace period",
    category: "Account Management",
  },
  // order-service, both from the same job files as the case sweep: they register
  // and record like every other job, and had no entry here, so the page named
  // them by raw id (row 499).
  help_notify_sweep: {
    name: "Help Request Notifications",
    description: "Tells sellers about new buyer help requests that are waiting for an answer",
    category: "Support",
  },
  seller_ledger_repair: {
    name: "Seller Ledger Repair",
    description: "Rewrites seller ledger rows the order record can derive after a write failed",
    category: "Payments",
  },
  // chatting-service. Not a schedule: the chat message consumer records this run
  // only when its drop breaker trips, so a Failed run here means the consumer
  // stopped taking messages on purpose rather than on a timer.
  chat_message_writer: {
    name: "Chat Message Writer",
    description: "Records a chat message the consumer could not store; it is not a scheduled job, so it shows as unregistered, and the offsets in the details are still in the topic under retention while the partition has moved on",
    frequency: "When the drop breaker trips",
    category: "Support",
  },
};

const UNDESCRIBED = "Undescribed";
const UNREGISTERED = "not currently registered";

type CronJobRow = {
  id: string;
  name: string;
  description: string;
  schedule: string;
  frequency: string;
  // True when `frequency` is the expression rather than a sentence, because the describer refused
  // the schedule. The page prints it in the schedule's own font, so the two cells read as the same
  // token instead of one value and one failed label.
  frequencyIsExpression: boolean;
  service: string;
  category: string;
  isActive: boolean;
  registered: boolean;
  // The word that answers "is this job healthy": Overdue when its last recorded
  // run is older than its own interval plus slack (row 1387), Pending when it has
  // never recorded one, otherwise what that run did. Overdue replaces the run's
  // own word here and `lastStatus` keeps it, so a job that failed and then
  // stopped is still counted as failed.
  //
  // Unreadable is not a health word at all: it says the last run could not be
  // read, which is a fact about this service rather than about the job. It is its
  // own word so that a Redis outage never renders as Pending, which reads as
  // "has not run yet" (row 2104).
  //
  // Missing is the third of those, and it is not Unreadable: the recorded-run
  // index names this job and the key holding its last run is gone. Nothing failed
  // to be read - the record is lost - so neither Pending ("has not started") nor
  // Unreadable ("cannot see") is true of it (row 01MB1TRNRV5).
  status: "Success" | "Failed" | "Pending" | "Running" | "Overdue" | "Unreadable" | "Missing";
  lastStatus: "Success" | "Failed" | "Pending" | "Running" | "Unreadable" | "Missing";
  // Why the last run could not be read, when it could not be. Present only on an
  // Unreadable row, so the page can say what failed instead of guessing.
  readError?: string;
  lastRun: Date | null;
  lastDuration: number | null;
  // How far past its own allowed gap the last run is, and what that gap is, so
  // the page can say "late by 40 minutes on a 15-minute job" rather than only
  // that something is wrong.
  overdue: boolean;
  overdueByMs: number | null;
  intervalMs: number | null;
  // When the run in flight started, for the row that reads Running. A run is
  // recorded only when it finishes, so without this a slow run measured from the
  // last completed one reads Overdue while it is working (row 1387).
  runningSince: string | null;
  errorMessage?: string;
  // What the last run reported about its own work, when it reported anything. A
  // sweep that asked 25 payments and could not read one records Success, and that
  // word is true - the run finished - so the number that says the run was not
  // entirely clean lives here rather than in a status of its own (register 1687).
  // The same Redis read that produced the status already carried it; nothing on
  // the page rendered it.
  lastDetails?: Record<string, unknown>;
};

// Last run of a job, as recorded by the service that runs it. A job that has not
// run since it was first recorded shows as Pending with no last run.
const getJobStatus = async (
  jobId: string,
): Promise<{
  status: "Success" | "Failed" | "Pending" | "Running" | "Unreadable" | "Missing";
  lastRun: Date | null;
  lastDuration: number | null;
  errorMessage?: string;
  lastDetails?: Record<string, unknown>;
  readError?: string;
}> => {
  // The tagged lookup rather than `getLastJobRun`, which answers `null` for an
  // absent key and a thrown read alike. That collapse is what put "Never" on a
  // dead Redis: null became Pending, and Pending with no last run is the page's
  // word for a job that has never run (row 2104).
  const lookup = await getLastRunOfSchedule(jobId);
  if (lookup.state === "unreadable") {
    return { status: "Unreadable", lastRun: null, lastDuration: null, readError: lookup.error };
  }
  if (lookup.state === "record_missing") {
    // The index says this job has run and every spelling of its key answers "no run recorded", so
    // the run was lost rather than never made. Pending would say the job has not started, which is
    // the one thing this state proves is false (row 01MB1TRNRV5).
    return { status: "Missing", lastRun: null, lastDuration: null };
  }
  if (lookup.state !== "ran") {
    return { status: "Pending", lastRun: null, lastDuration: null };
  }
  const last = lookup.run;
  return {
    status: last.status,
    lastRun: new Date(last.startedAt),
    lastDuration: last.durationMs,
    ...(last.error ? { errorMessage: last.error } : {}),
    // Passed through as the job wrote it. The page decides what it can render: most
    // jobs report counts that are not about readability at all, and a row that
    // grows a number it cannot explain is worse than one that shows the word alone.
    ...(last.details && typeof last.details === "object" ? { lastDetails: last.details } : {}),
  };
};

// The page's only source of truth for which jobs exist: the registry the running
// services publish, unioned with every id that has ever recorded a run. The union
// is deliberate - a job whose service stopped registering it must stay visible,
// marked as not currently registered, or a deleted job and a broken job look the
// same: absent.
const buildCronJobs = async (): Promise<{
  jobs: CronJobRow[];
  readError: string | null;
  unparsed: string[];
}> => {
  // Both reads in one call, with the failure kept. `[]` from either one used to
  // reach the page as an empty fleet, so a full outage rendered "No cron jobs
  // found" (row 2104). The rows are still built from whatever was readable.
  const sources = await readCronJobSources();
  const registered = new Map(sources.registry.map((entry) => [entry.id, entry]));

  // Grouped, not unioned: the union listed every job twice, once under each
  // spelling - one row with a name and no schedule, one with a schedule and no
  // name, the second marked as if the service had stopped registering it
  // (row 499). A job that genuinely stopped registering still appears, because
  // its recorded id is still in the group.
  const groups = new Map<string, { ids: string[]; registryId?: string }>();
  for (const id of [...registered.keys(), ...sources.recorded]) {
    const key = canonicalJobId(id);
    const group = groups.get(key) ?? { ids: [] };
    if (!group.ids.includes(id)) {
      group.ids.push(id);
    }
    if (registered.has(id)) {
      group.registryId = id;
    }
    groups.set(key, group);
  }

  const jobs = await Promise.all(
    [...groups.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      // Typed at the callback because the row's `status` is built from a three-way ternary over
      // the last run, the overdue check and the read: without the annotation the literal widens to
      // `string` and the row stops being a CronJobRow.
      .map(async ([key, group]): Promise<CronJobRow> => {
        // The row keeps the id its runs are recorded under, so the history and
        // failure lookups behind this page still find them; the registry
        // supplies the schedule, the service and the fact that it is running.
        const recordedId = group.ids.find((id) => !registered.has(id));
        const id = recordedId ?? group.registryId ?? group.ids[0];
        const entry = group.registryId ? registered.get(group.registryId) : undefined;
        const display = JOB_DISPLAY[id] ?? JOB_DISPLAY[key];
        const statusInfo = await latestStatus(group.ids);
        // Only a job that is still registered has an expression to be late
        // against. An unregistered id keeps its last run and its "not currently
        // registered" service, which is already a different word from a job that
        // is running and one that never ran.
        // A run in flight counts as activity, and the row says Running while it
        // goes: a fifteen-minute job measured from its last completed run would
        // read Overdue ten minutes into a healthy run, because the slack for that
        // cadence is ten minutes. The mark only counts when it is newer than the
        // last completed run, so a mark left by a dead process cannot hide a job
        // that has genuinely stopped.
        const startedAt = await getJobStartedAt(id);
        const inFlight =
          startedAt && (!statusInfo.lastRun || startedAt.getTime() > statusInfo.lastRun.getTime())
            ? startedAt
            : null;
        const staleness = entry
          ? jobRunOverdue({
              expression: entry.expression,
              lastStartedAt: inFlight ?? statusInfo.lastRun,
            })
          : null;
        const overdue = Boolean(staleness?.overdue);
        return {
          id,
          name: display?.name ?? id,
          description: display?.description ?? "No description recorded for this job id yet.",
          // The schedule is the expression the service registered, not a copy, and the words for it
          // travelled from the same call that registered it.
          //
          // When the describer refused there are no words, and the frequency carries the expression
          // rather than a dash: a dash read as missing data, and on a phone its title - the only
          // thing saying what it meant - cannot be reached. Saying the true thing twice costs a
          // reader nothing; saying nothing once costs them the fact that there is a schedule at all.
          // What keeps the repeat from reading as a label that failed is the font, which is why the
          // row says so in a field rather than leaving the page to guess by comparing strings
          // (row 2043). The test is `!entry.label` and not `label === null`: a payload from a build
          // that predates the label has no key at all, which is exactly the payload this comment
          // describes, and a null test let that one through in the body font.
          schedule: entry?.expression ?? "",
          frequency: entry ? entry.label ?? entry.expression : display?.frequency ?? "",
          frequencyIsExpression: Boolean(entry && !entry.label),
          service: entry?.service ?? UNREGISTERED,
          category: display?.category ?? UNDESCRIBED,
          isActive: Boolean(entry),
          registered: Boolean(entry),
          ...statusInfo,
          status: inFlight ? "Running" : overdue ? "Overdue" : statusInfo.status,
          lastStatus: statusInfo.status,
          overdue,
          overdueByMs: staleness?.overdueByMs ?? null,
          intervalMs: staleness?.intervalMs ?? null,
          runningSince: inFlight ? inFlight.toISOString() : null,
        };
      }),
  );
  // `?? []` because a caller's double (and any caller built against the older shape) may not carry
  // the field, and an undefined list would throw on `.length` inside the details route.
  return { jobs, readError: sources.readError, unparsed: sources.unparsed ?? [] };
};

// The most recent run across every spelling of one job, so a job that recorded
// under one id before a rename does not read as Pending for ever.
const latestStatus = async (
  ids: string[],
): Promise<Awaited<ReturnType<typeof getJobStatus>>> => {
  const statuses = await Promise.all(ids.map((id) => getJobStatus(id)));
  return statuses.reduce((latest, current) => {
    // An unreadable spelling outranks a silent one when nothing has a run to
    // compare: one of this job's names could not be read, and that is the fact
    // the row has to carry. A run in either spelling still wins over both, which
    // is why this sits below the lastRun comparisons rather than above them.
    if (!latest.lastRun && !current.lastRun) {
      if (latest.status === "Unreadable") return latest;
      return current.status === "Unreadable" ? current : latest;
    }
    if (!latest.lastRun) {
      return current.lastRun ? current : latest;
    }
    if (!current.lastRun) {
      return latest;
    }
    return current.lastRun > latest.lastRun ? current : latest;
  });
};

// Get all cron jobs with their current status
export const getAllCronJobs = async (req: Request, res: Response) => {
  try {
    const {
      page = 1,
      limit = 10,
      search = "",
      status = "",
      category = "",
      sortBy = "name",
      sortOrder = "asc",
    } = req.query;

    const built = await buildCronJobs();
    const readError = built.readError;
    const unparsed = built.unparsed;
    let filteredJobs = built.jobs;

    // Apply search filter
    if (search) {
      const searchTerm = (search as string).toLowerCase();
      filteredJobs = filteredJobs.filter(
        (job) =>
          job.name.toLowerCase().includes(searchTerm) ||
          job.description.toLowerCase().includes(searchTerm) ||
          job.service.toLowerCase().includes(searchTerm) ||
          job.id.toLowerCase().includes(searchTerm),
      );
    }

    // Apply category filter
    if (category && category !== "all") {
      filteredJobs = filteredJobs.filter((job) => job.category === category);
    }

    // Apply status filter
    if (status && status !== "all") {
      // The word the row shows, and only that word: counts, filters and badges all
      // describe what the operator sees, so a row reading Overdue is found under
      // Overdue and never under the outcome of its last run.
      const wanted = (status as string).toLowerCase();
      filteredJobs = filteredJobs.filter((job) => job.status.toLowerCase() === wanted);
    }

    // Apply sorting
    filteredJobs.sort((a, b) => {
      let aValue: any = a[sortBy as keyof typeof a];
      let bValue: any = b[sortBy as keyof typeof b];

      if (sortBy === "lastRun") {
        // A row whose last run could not be read has no position on a timeline of
        // last runs. Left at the 0 that a null used to become, it sorts as the
        // oldest job on the fleet - which reads as neglect, the one thing it is
        // not. It sorts last in both directions instead.
        const aUnreadable = a.status === "Unreadable";
        const bUnreadable = b.status === "Unreadable";
        if (aUnreadable !== bUnreadable) return aUnreadable ? 1 : -1;
        aValue = aValue ? new Date(aValue).getTime() : 0;
        bValue = bValue ? new Date(bValue).getTime() : 0;
      } else if (typeof aValue === "string") {
        aValue = aValue.toLowerCase();
        bValue = String(bValue).toLowerCase();
      }

      if (sortOrder === "desc") {
        return bValue > aValue ? 1 : -1;
      }
      return aValue > bValue ? 1 : -1;
    });

    // Apply pagination
    const startIndex = (Number(page) - 1) * Number(limit);
    const endIndex = startIndex + Number(limit);
    const paginatedJobs = filteredJobs.slice(startIndex, endIndex);

    // Calculate statistics
    const stats = {
      total: filteredJobs.length,
      active: filteredJobs.filter((job) => job.registered).length,
      unregistered: filteredJobs.filter((job) => !job.registered).length,
      // Counted by the word the row shows, so the cards add up to the rows on the
      // page. A job that failed and then stopped reads Overdue, so it is counted
      // there and its failure is written under its badge rather than being counted
      // as a Failed row the operator cannot find.
      successful: filteredJobs.filter((job) => job.status === "Success").length,
      failed: filteredJobs.filter((job) => job.status === "Failed").length,
      running: filteredJobs.filter((job) => job.status === "Running").length,
      pending: filteredJobs.filter((job) => job.status === "Pending").length,
      overdue: filteredJobs.filter((job) => job.status === "Overdue").length,
      // Counted apart from Pending on purpose: an unreadable row is not a job that
      // has not run, and a card that added it to Pending would put the outage back
      // into the reassuring number it was removed from.
      unreadable: filteredJobs.filter((job) => job.status === "Unreadable").length,
    };

    return res.status(200).json({
      success: true,
      data: {
        jobs: paginatedJobs,
        pagination: {
          currentPage: Number(page),
          totalPages: Math.ceil(filteredJobs.length / Number(limit)),
          totalItems: filteredJobs.length,
          itemsPerPage: Number(limit),
          hasNext: endIndex < filteredJobs.length,
          hasPrev: Number(page) > 1,
        },
        stats,
        // A job whose run could not be recorded leaves no last-run row at all,
        // so it reads exactly like a job that never ran. These are the ones that
        // fell back to Mongo, reported beside the stats rather than inferred
        // from a "Never" (row 402).
        recordFailures: await getJobRecordFailures(),
        // Why the rows above may be incomplete. Null means both lists were read;
        // a string means at least one was not, and the page says so instead of
        // rendering the rows it did get as the whole fleet (row 2104).
        readError,
        // Services whose registry entry did not parse. This is not `readError`: the read worked and
        // one service's payload did not, so these are rows that are missing from a list that is
        // otherwise complete, and saying "the list could not be read" about it was wrong.
        unparsed,
      },
    });
  } catch (error: any) {
    console.error("Error fetching cron jobs:", error);
    return res.status(500).json({
      success: false,
      message: "Failed to fetch cron jobs",
    });
  }
};

// Get detailed information about a specific cron job
export const getCronJobDetails = async (req: Request, res: Response) => {
  try {
    const jobId = pathParam(req, "jobId");

    const { jobs, readError, unparsed } = await buildCronJobs();
    const job =
      jobs.find((entry) => entry.id === jobId) ??
      // A row links by the id its runs are recorded under, but a bookmarked link
      // may carry the registry's spelling of the same job (row 499).
      jobs.find((entry) => canonicalJobId(entry.id) === canonicalJobId(jobId));
    if (!job) {
      // A job missing from a list that was read is not found. A job missing from a list that could
      // not be read is a job this request never looked up, and answering "not found" about it is a
      // claim the read does not support (row 01MB1MX95R). The two are told apart, and a service
      // whose registry entry did not parse is a third thing again: the list was read and that
      // service's jobs are not in it, so the operator is sent to the service, not to the registry.
      if (readError) {
        return res.status(503).json({
          success: false,
          message: "The job list could not be read, so this job could not be looked up",
          readError,
        });
      }
      if (unparsed.length) {
        return res.status(503).json({
          success: false,
          message: `The job list was read, but the registry entry for ${unparsed.join(", ")} could not be parsed, so this job could not be looked up`,
          unparsed,
        });
      }
      return res.status(404).json({
        success: false,
        message: "Cron job not found",
      });
    }

    // Real runs recorded by the job (most recent first, up to 20). Read under the id the row itself
    // carries, and under both spellings: the path can arrive under the registry's name while the runs
    // were recorded under the canonical one, and reading the raw param found the row and then an
    // empty key. A failed read is reported rather than shown as "never ran" - the two are different
    // facts and only one of them is about the job.
    const { runs: history, readFailed: historyReadError } = await readJobHistory(job.id);
    const executionHistory = history.map((run, i) => ({
      // The row's id, not the path's: two links to one job should name its runs the same way.
      id: `exec_${job.id}_${i}`,
      startTime: new Date(run.startedAt),
      endTime: new Date(new Date(run.startedAt).getTime() + run.durationMs),
      status: run.status,
      duration: run.durationMs,
      details: run.error ? { ...(run.details || {}), error: run.error } : run.details || {},
    }));
    const succeeded = history.filter((run) => run.status === "Success").length;
    const sevenDaysAgo = Date.now() - 7 * 24 * 60 * 60 * 1000;

    return res.status(200).json({
      success: true,
      data: {
        job,
        executionHistory,
        historyReadError,
        recentLogs: [],
        performance: {
          // Null, not 0: a job with no runs in the window has no average duration and no success
          // rate, and 0% reads as a job that fails everything rather than one with nothing to count.
          averageDuration: history.length
            ? Math.round(history.reduce((sum, run) => sum + run.durationMs, 0) / history.length)
            : null,
          successRate: history.length
            ? Math.round((succeeded / history.length) * 1000) / 10
            : null,
          totalExecutions: history.length,
          lastWeekExecutions: history.filter(
            (run) => new Date(run.startedAt).getTime() >= sevenDaysAgo,
          ).length,
        },
      },
    });
  } catch (error: any) {
    console.error("Error fetching cron job details:", error);
    return res.status(500).json({
      success: false,
      message: "Failed to fetch cron job details",
    });
  }
};

// Get cron job categories for filtering
export const getCronJobCategories = async (req: Request, res: Response) => {
  try {
    const categories = [...new Set((await buildCronJobs()).jobs.map((job) => job.category))].sort();

    return res.status(200).json({
      success: true,
      data: categories,
    });
  } catch (error: any) {
    console.error("Error fetching cron job categories:", error);
    return res.status(500).json({
      success: false,
      message: "Failed to fetch categories",
    });
  }
};

// Get cron jobs statistics
export const getCronJobsStats = async (req: Request, res: Response) => {
  try {
    const { jobs, readError } = await buildCronJobs();

    const categories: Record<string, number> = {};
    for (const job of jobs) {
      categories[job.category] = (categories[job.category] ?? 0) + 1;
    }

    const stats = {
      total: jobs.length,
      active: jobs.filter((job) => job.registered).length,
      inactive: jobs.filter((job) => !job.registered).length,
      successful: jobs.filter((job) => job.status === "Success").length,
      failed: jobs.filter((job) => job.status === "Failed").length,
      running: jobs.filter((job) => job.status === "Running").length,
      pending: jobs.filter((job) => job.status === "Pending").length,
      unreadable: jobs.filter((job) => job.status === "Unreadable").length,
      overdue: jobs.filter((job) => job.status === "Overdue").length,
      missing: jobs.filter((job) => job.status === "Missing").length,
      categories,
      // The counts are of the rows that could be read. Without this the cards answer 0 for a
      // fleet the list could not read, which is the same false all-clear the table already
      // refuses to print (row 01MB1VT9X3).
      readError,
    };

    return res.status(200).json({
      success: true,
      data: stats,
    });
  } catch (error: any) {
    console.error("Error fetching cron jobs stats:", error);
    return res.status(500).json({
      success: false,
      message: "Failed to fetch stats",
    });
  }
};
