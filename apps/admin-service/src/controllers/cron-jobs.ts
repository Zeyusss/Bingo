import { Request, Response } from "express";
import {
  getJobHistory,
  getJobRecordFailures,
  getJobRegistry,
  getLastJobRun,
  getRecordedJobIds,
} from "@packages/libs/job-runs";
import { pathParam } from "@packages/middleware/params";

// What a job id is called and how it is described to an operator. Display text
// only: the list of jobs comes from the registry each service publishes at boot
// (row 392), so an id with no entry here still appears - named by its raw id and
// filed under "Undescribed". A job that shows as a raw id is a missing paragraph
// someone will write; a job that shows as nothing is a job that vanished, which
// is the failure this page existed to prevent.
type JobDisplay = {
  name: string;
  description: string;
  frequency: string;
  category: string;
};

const JOB_DISPLAY: Record<string, JobDisplay> = {
  // order-service
  order_mark_abandoned: {
    name: "Abandoned Order Sweep",
    description: "Marks unpaid orders abandoned and restores the stock they held",
    frequency: "Every 15 minutes",
    category: "Order Lifecycle",
  },
  order_recovery_emails: {
    name: "Abandoned Order Recovery Emails",
    description: "Emails buyers whose order was abandoned before payment",
    frequency: "Every 30 minutes",
    category: "Email Marketing",
  },
  order_confirm_delivered: {
    name: "Delivered Receipt Confirmation",
    description: "Confirms orders the carrier reports delivered and opens the review window",
    frequency: "Hourly at :17",
    category: "Order Lifecycle",
  },
  order_reconcile_refunds: {
    name: "Refund Reconciliation",
    description: "Reconciles refunds against Stripe and finishes any left half-applied",
    frequency: "Every 30 minutes",
    category: "Payments",
  },
  order_cleanup_abandoned: {
    name: "Abandoned Order Cleanup",
    description: "Deletes abandoned orders older than the retention window",
    frequency: "Daily at 03:00",
    category: "Database Maintenance",
  },
  order_refresh_ratings: {
    name: "Stale Rating Refresh",
    description: "Recomputes product and shop ratings that changed since their last refresh",
    frequency: "Every 15 minutes",
    category: "Catalogue",
  },
  order_reconcile_coupon_usage: {
    name: "Coupon Usage Reconciliation",
    description: "Rebuilds coupon usage counts from the orders that actually used them",
    frequency: "Hourly at :23",
    category: "Payments",
  },
  order_reconcile_reserved_stock: {
    name: "Reserved Stock Reconciliation",
    description: "Releases stock reserved by orders that never completed",
    frequency: "Hourly at :41",
    category: "Catalogue",
  },
  order_card_delivery: {
    name: "Paid Card Undelivered Follow-up",
    description: "Finds orders paid by card with no delivery and escalates them",
    frequency: "Hourly at :37",
    category: "Payments",
  },
  case_sweep: {
    name: "Case Sweep",
    description: "Advances open buyer cases whose waiting period has passed",
    frequency: "Every 15 minutes",
    category: "Support",
  },
  reconciliation_sweep: {
    name: "Payment Reconciliation Sweep",
    description: "Compares recorded payments with the provider and reports the differences",
    frequency: "Hourly",
    category: "Payments",
  },
  order_notifications: {
    name: "Order Notifications",
    description: "Sends the order status notifications queued since the last run",
    frequency: "Every 2 minutes",
    category: "Email Marketing",
  },
  // product-service
  abandoned_cart_daily_reminder: {
    name: "Abandoned Cart Daily Reminders",
    description: "Send daily reminder emails for recently abandoned carts",
    frequency: "Daily at 10:00 AM UTC",
    category: "Email Marketing",
  },
  abandoned_cart_followup_reminder: {
    name: "Abandoned Cart Follow-up Reminders",
    description: "Send follow-up reminder emails every 3 days for abandoned carts",
    frequency: "Every 3 days at 2:00 PM UTC",
    category: "Email Marketing",
  },
  abandoned_cart_weekly_cleanup: {
    name: "Abandoned Cart Weekly Cleanup",
    description: "Clean up abandoned carts and cart items older than 7 days",
    frequency: "Weekly on Sunday at 3:00 AM UTC",
    category: "Database Maintenance",
  },
  abandoned_cart_monthly_cleanup: {
    name: "Abandoned Cart Monthly Deep Cleanup",
    description: "Deep cleanup of carts, cart items and orphaned records older than 30 days",
    frequency: "Monthly on the 1st at 4:00 AM UTC",
    category: "Database Maintenance",
  },
  product_deletion_cleanup: {
    name: "Product Deletion Cleanup",
    description: "Permanently delete products marked for deletion after the grace period",
    frequency: "Every hour",
    category: "Database Maintenance",
  },
  // seller-service
  shop_deletion_processing: {
    name: "Shop Deletion Processing",
    description: "Process shop deletions and block associated sellers after the grace period",
    frequency: "Every hour",
    category: "Account Management",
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
  service: string;
  category: string;
  isActive: boolean;
  registered: boolean;
  status: "Success" | "Failed" | "Pending" | "Running";
  lastRun: Date | null;
  lastDuration: number | null;
  errorMessage?: string;
};

// Last run of a job, as recorded by the service that runs it. A job that has not
// run since it was first recorded shows as Pending with no last run.
const getJobStatus = async (
  jobId: string,
): Promise<{
  status: "Success" | "Failed" | "Pending" | "Running";
  lastRun: Date | null;
  lastDuration: number | null;
  errorMessage?: string;
}> => {
  const last = await getLastJobRun(jobId);
  if (!last) {
    return { status: "Pending", lastRun: null, lastDuration: null };
  }
  return {
    status: last.status,
    lastRun: new Date(last.startedAt),
    lastDuration: last.durationMs,
    ...(last.error ? { errorMessage: last.error } : {}),
  };
};

// The page's only source of truth for which jobs exist: the registry the running
// services publish, unioned with every id that has ever recorded a run. The union
// is deliberate - a job whose service stopped registering it must stay visible,
// marked as not currently registered, or a deleted job and a broken job look the
// same: absent.
const buildCronJobs = async (): Promise<CronJobRow[]> => {
  const [registry, recorded] = await Promise.all([
    getJobRegistry(),
    getRecordedJobIds(),
  ]);
  const registered = new Map(registry.map((entry) => [entry.id, entry]));
  const ids = [...new Set([...registered.keys(), ...recorded])].sort();

  return Promise.all(
    ids.map(async (id) => {
      const entry = registered.get(id);
      const display = JOB_DISPLAY[id];
      const statusInfo = await getJobStatus(id);
      return {
        id,
        name: display?.name ?? id,
        description: display?.description ?? "No description recorded for this job id yet.",
        // The schedule is the expression the service registered, not a copy.
        schedule: entry?.expression ?? "",
        frequency: display?.frequency ?? "",
        service: entry?.service ?? UNREGISTERED,
        category: display?.category ?? UNDESCRIBED,
        isActive: Boolean(entry),
        registered: Boolean(entry),
        ...statusInfo,
      };
    }),
  );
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

    let filteredJobs = await buildCronJobs();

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
      filteredJobs = filteredJobs.filter(
        (job) => job.status.toLowerCase() === (status as string).toLowerCase(),
      );
    }

    // Apply sorting
    filteredJobs.sort((a, b) => {
      let aValue: any = a[sortBy as keyof typeof a];
      let bValue: any = b[sortBy as keyof typeof b];

      if (sortBy === "lastRun") {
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
      successful: filteredJobs.filter((job) => job.status === "Success").length,
      failed: filteredJobs.filter((job) => job.status === "Failed").length,
      running: filteredJobs.filter((job) => job.status === "Running").length,
      pending: filteredJobs.filter((job) => job.status === "Pending").length,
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

    const job = (await buildCronJobs()).find((entry) => entry.id === jobId);
    if (!job) {
      return res.status(404).json({
        success: false,
        message: "Cron job not found",
      });
    }

    // Real runs recorded by the job (most recent first, up to 20).
    const history = await getJobHistory(jobId);
    const executionHistory = history.map((run, i) => ({
      id: `exec_${jobId}_${i}`,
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
        recentLogs: [],
        performance: {
          averageDuration: history.length
            ? Math.round(history.reduce((sum, run) => sum + run.durationMs, 0) / history.length)
            : 0,
          successRate: history.length
            ? Math.round((succeeded / history.length) * 1000) / 10
            : 0,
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
    const categories = [...new Set((await buildCronJobs()).map((job) => job.category))].sort();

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
    const jobs = await buildCronJobs();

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
      categories,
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
