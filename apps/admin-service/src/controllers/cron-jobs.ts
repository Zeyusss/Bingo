import { Request, Response } from "express";
import {
  getJobHistory,
  getJobRecordFailures,
  getLastJobRun,
} from "@packages/libs/job-runs";
import { pathParam } from "@packages/middleware/params";

// Define cron job configurations
const CRON_JOBS_CONFIG = [
  {
    id: "abandoned_cart_daily_reminder",
    name: "Abandoned Cart Daily Reminders",
    description: "Send daily reminder emails for recently abandoned carts",
    schedule: "0 10 * * *",
    frequency: "Daily at 10:00 AM UTC",
    service: "product-service",
    category: "Email Marketing",
    isActive: true,
  },
  {
    id: "abandoned_cart_followup_reminder",
    name: "Abandoned Cart Follow-up Reminders",
    description:
      "Send follow-up reminder emails every 3 days for abandoned carts",
    schedule: "0 14 */3 * *",
    frequency: "Every 3 days at 2:00 PM UTC",
    service: "product-service",
    category: "Email Marketing",
    isActive: true,
  },
  {
    id: "abandoned_cart_weekly_cleanup",
    name: "Abandoned Cart Weekly Cleanup",
    description: "Clean up abandoned carts and cart items older than 7 days",
    schedule: "0 3 * * 0",
    frequency: "Weekly on Sunday at 3:00 AM UTC",
    service: "product-service",
    category: "Database Maintenance",
    isActive: true,
  },
  {
    id: "abandoned_cart_monthly_cleanup",
    name: "Abandoned Cart Monthly Deep Cleanup",
    description:
      "Deep cleanup of carts, cart items, and orphaned records older than 30 days",
    schedule: "0 4 1 * *",
    frequency: "Monthly on 1st at 4:00 AM UTC",
    service: "product-service",
    category: "Database Maintenance",
    isActive: true,
  },
  {
    id: "product_deletion_cleanup",
    name: "Product Deletion Cleanup",
    description:
      "Permanently delete products marked for deletion after grace period",
    schedule: "0 * * * *",
    frequency: "Every hour",
    service: "product-service",
    category: "Database Maintenance",
    isActive: true,
  },
  {
    id: "shop_deletion_processing",
    name: "Shop Deletion Processing",
    description:
      "Process shop deletions and block associated sellers after grace period",
    schedule: "0 * * * *",
    frequency: "Every hour",
    service: "seller-service",
    category: "Account Management",
    isActive: true,
  },
];

// Helper function to calculate accurate next run times based on cron schedules
const getNextRunTime = (cronSchedule: string, jobId: string): Date => {
  const now = new Date();
  const nextRun = new Date(now);

  switch (jobId) {
    case "abandoned_cart_daily_reminder": {
      // Daily at 10:00 AM UTC
      nextRun.setUTCHours(10, 0, 0, 0);
      if (nextRun <= now) {
        nextRun.setUTCDate(nextRun.getUTCDate() + 1);
      }
      break;
    }

    case "abandoned_cart_followup_reminder": {
      // Every 3 days at 2:00 PM UTC
      nextRun.setUTCHours(14, 0, 0, 0);
      while (nextRun <= now) {
        nextRun.setUTCDate(nextRun.getUTCDate() + 3);
      }
      break;
    }

    case "abandoned_cart_weekly_cleanup": {
      // Weekly on Sunday at 3:00 AM UTC
      nextRun.setUTCHours(3, 0, 0, 0);
      // Find next Sunday
      const daysUntilNextSunday = (7 - nextRun.getUTCDay()) % 7;
      if (daysUntilNextSunday === 0 && nextRun <= now) {
        nextRun.setUTCDate(nextRun.getUTCDate() + 7);
      } else {
        nextRun.setUTCDate(nextRun.getUTCDate() + daysUntilNextSunday);
      }
      break;
    }

    case "abandoned_cart_monthly_cleanup": {
      // Monthly on 1st at 4:00 AM UTC
      nextRun.setUTCDate(1);
      nextRun.setUTCHours(4, 0, 0, 0);
      if (nextRun <= now) {
        nextRun.setUTCMonth(nextRun.getUTCMonth() + 1);
      }
      break;
    }

    case "product_deletion_cleanup":
    case "shop_deletion_processing":
      // Hourly jobs
      nextRun.setUTCMinutes(0, 0, 0);
      nextRun.setUTCHours(nextRun.getUTCHours() + 1);
      break;

    default:
      // Default hourly
      nextRun.setUTCHours(nextRun.getUTCHours() + 1, 0, 0, 0);
  }

  return nextRun;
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

    let filteredJobs = [...CRON_JOBS_CONFIG];

    // Apply search filter
    if (search) {
      const searchTerm = (search as string).toLowerCase();
      filteredJobs = filteredJobs.filter(
        (job) =>
          job.name.toLowerCase().includes(searchTerm) ||
          job.description.toLowerCase().includes(searchTerm) ||
          job.service.toLowerCase().includes(searchTerm),
      );
    }

    // Apply category filter
    if (category && category !== "all") {
      filteredJobs = filteredJobs.filter((job) => job.category === category);
    }

    // Get status for each job and apply status filter
    const jobsWithStatus = await Promise.all(
      filteredJobs.map(async (job) => {
        const statusInfo = await getJobStatus(job.id);
        const nextRun = getNextRunTime(job.schedule, job.id);

        return {
          ...job,
          ...statusInfo,
          nextRun,
        };
      }),
    );

    // Apply status filter
    let finalJobs = jobsWithStatus;
    if (status && status !== "all") {
      finalJobs = jobsWithStatus.filter(
        (job) => job.status.toLowerCase() === (status as string).toLowerCase(),
      );
    }

    // Apply sorting
    finalJobs.sort((a, b) => {
      let aValue: any = a[sortBy as keyof typeof a];
      let bValue: any = b[sortBy as keyof typeof b];

      if (sortBy === "lastRun" || sortBy === "nextRun") {
        aValue = aValue ? new Date(aValue).getTime() : 0;
        bValue = bValue ? new Date(bValue).getTime() : 0;
      } else if (typeof aValue === "string") {
        aValue = aValue.toLowerCase();
        bValue = bValue.toLowerCase();
      }

      if (sortOrder === "desc") {
        return bValue > aValue ? 1 : -1;
      }
      return aValue > bValue ? 1 : -1;
    });

    // Apply pagination
    const startIndex = (Number(page) - 1) * Number(limit);
    const endIndex = startIndex + Number(limit);
    const paginatedJobs = finalJobs.slice(startIndex, endIndex);

    // Calculate statistics
    const stats = {
      total: finalJobs.length,
      active: finalJobs.filter((job) => job.isActive).length,
      successful: finalJobs.filter((job) => job.status === "Success").length,
      failed: finalJobs.filter((job) => job.status === "Failed").length,
      running: finalJobs.filter((job) => job.status === "Running").length,
      pending: finalJobs.filter((job) => job.status === "Pending").length,
    };

    return res.status(200).json({
      success: true,
      data: {
        jobs: paginatedJobs,
        pagination: {
          currentPage: Number(page),
          totalPages: Math.ceil(finalJobs.length / Number(limit)),
          totalItems: finalJobs.length,
          itemsPerPage: Number(limit),
          hasNext: endIndex < finalJobs.length,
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

    const job = CRON_JOBS_CONFIG.find((j) => j.id === jobId);
    if (!job) {
      return res.status(404).json({
        success: false,
        message: "Cron job not found",
      });
    }

    const statusInfo = await getJobStatus(jobId);
    const nextRun = getNextRunTime(job.schedule, job.id);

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
        job: {
          ...job,
          ...statusInfo,
          nextRun,
        },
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
    const categories = [
      ...new Set(CRON_JOBS_CONFIG.map((job) => job.category)),
    ];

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
    const jobsWithStatus = await Promise.all(
      CRON_JOBS_CONFIG.map(async (job) => {
        const statusInfo = await getJobStatus(job.id);
        return { ...job, ...statusInfo };
      }),
    );

    const stats = {
      total: jobsWithStatus.length,
      active: jobsWithStatus.filter((job) => job.isActive).length,
      inactive: jobsWithStatus.filter((job) => !job.isActive).length,
      successful: jobsWithStatus.filter((job) => job.status === "Success")
        .length,
      failed: jobsWithStatus.filter((job) => job.status === "Failed").length,
      running: jobsWithStatus.filter((job) => job.status === "Running").length,
      pending: jobsWithStatus.filter((job) => job.status === "Pending").length,
      categories: {
        "Email Marketing": jobsWithStatus.filter(
          (job) => job.category === "Email Marketing",
        ).length,
        "Database Maintenance": jobsWithStatus.filter(
          (job) => job.category === "Database Maintenance",
        ).length,
        "Account Management": jobsWithStatus.filter(
          (job) => job.category === "Account Management",
        ).length,
      },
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
