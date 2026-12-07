import { scheduleJob } from '@packages/libs/lifecycle';
import { acquireCronLock, withCronClaim } from '@packages/libs/cron-lock';
import { sweepOrphanedCartLines } from '../utils/cart-prune';
import { processAbandonedCarts } from '../services/abandoned-cart.service';
import prisma from '@packages/libs/prisma';
import { recordJobRun } from '@packages/libs/job-runs';

// audit-log job names -> ids shown on the admin cron dashboard
const CRON_JOB_IDS: Record<string, string> = {
  daily_reminder: 'abandoned_cart_daily_reminder',
  followup_reminder: 'abandoned_cart_followup_reminder',
  weekly_cleanup: 'abandoned_cart_weekly_cleanup',
  monthly_deep_cleanup: 'abandoned_cart_monthly_cleanup',
};

// Audit logging helper for cron jobs
const cronAuditLog = (jobName: string, action: string, details: any, success: boolean, error?: string) => {
  const logEntry = {
    timestamp: new Date().toISOString(),
    jobName,
    action,
    details,
    success,
    error,
    service: 'abandoned-cart-cron'
  };
  console.log(`CRON_AUDIT: ${JSON.stringify(logEntry)}`);

  const dashboardId = CRON_JOB_IDS[jobName];
  if (dashboardId && (action === 'completed' || action === 'failed')) {
    const durationMs = Number(details?.processingTimeMs) || 0;
    void recordJobRun(dashboardId, {
      status: action === 'completed' ? 'Success' : 'Failed',
      startedAt: new Date(Date.now() - durationMs).toISOString(),
      durationMs,
      ...(error ? { error } : {}),
      details: { ...details },
    });
  }
};

// ===== JOB 1: DAILY EMAIL REMINDERS =====
// Runs daily at 10:00 AM UTC to send reminder emails for recently abandoned carts
const dailyReminderJob = scheduleJob('cart-daily-reminder', '0 10 * * *', async () => {
  if (!(await acquireCronLock('cart-daily-reminder', 23 * 60 * 60 * 1000))) return;
  const startTime = Date.now();
  const jobId = `daily_${Date.now()}`;
  
  try {
    cronAuditLog('daily_reminder', 'started', { jobId }, true);
    
    const result = await processAbandonedCarts();
    const processingTime = Date.now() - startTime;
    
    cronAuditLog('daily_reminder', 'completed', {
      jobId,
      emailsSent: result.sent,
      errors: result.errors,
      processingTimeMs: processingTime
    }, true);
    
    // Critical logging for monitoring
    if (result.errors > 0) {
      console.error(`CRITICAL: Daily reminder job encountered ${result.errors} errors`);
    }
  } catch (error: any) {
    const processingTime = Date.now() - startTime;
    console.error('CRITICAL: Error in daily reminder job:', error);
    cronAuditLog('daily_reminder', 'failed', {
      jobId,
      error: error.message,
      processingTimeMs: processingTime
    }, false, error.message);
  }
}, {
  timezone: "UTC"
});

// ===== JOB 2: FOLLOW-UP EMAIL REMINDERS =====
// Runs every 3 days at 2:00 PM UTC for follow-up emails
const followUpReminderJob = scheduleJob('cart-followup-reminder', '0 14 */3 * *', async () => {
  // The claim is given back when this returns, and the TTL is only the backstop
  // for a replica that dies holding it. It used to be `acquireCronLock`, which
  // never releases, so the TTL was the only thing that freed the claim - and 71
  // hours outlives the 24 hours between the 31st and the 1st, which skipped this
  // job's first run in every 31-day month and its 28th-to-1st run in February.
  // Repeating a run is safe: `processAbandonedCarts` claims each cart before it
  // sends, so a second replica's tick finds every cart already claimed.
  await withCronClaim('cart-followup-reminder', 71 * 60 * 60 * 1000, async () => {
    const startTime = Date.now();
    const jobId = `followup_${Date.now()}`;

    try {
      cronAuditLog('followup_reminder', 'started', { jobId }, true);

      const result = await processAbandonedCarts();
      const processingTime = Date.now() - startTime;

      cronAuditLog('followup_reminder', 'completed', {
        jobId,
        emailsSent: result.sent,
        errors: result.errors,
        processingTimeMs: processingTime
      }, true);

      // Critical logging for monitoring
      if (result.errors > 0) {
        console.error(`CRITICAL: Follow-up reminder job encountered ${result.errors} errors`);
      }
    } catch (error: any) {
      const processingTime = Date.now() - startTime;
      console.error('CRITICAL: Error in follow-up reminder job:', error);
      cronAuditLog('followup_reminder', 'failed', {
        jobId,
        error: error.message,
        processingTimeMs: processingTime
      }, false, error.message);
    }
  });
}, {
  timezone: "UTC"
});

// ===== JOB 3: WEEKLY CLEANUP (7+ DAYS OLD) =====
// Runs every Sunday at 3:00 AM UTC to delete carts abandoned for more than 7 days
const weeklyCleanupJob = scheduleJob('cart-weekly-cleanup', '0 3 * * 0', async () => {
  if (!(await acquireCronLock('cart-weekly-cleanup', 6 * 24 * 60 * 60 * 1000))) return;
  const startTime = Date.now();
  const jobId = `weekly_cleanup_${Date.now()}`;
  const sevenDaysAgo = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000);
  
  try {
    cronAuditLog('weekly_cleanup', 'started', { 
      jobId, 
      cutoffDate: sevenDaysAgo.toISOString() 
    }, true);
    
    // Find the abandoned carts first: only their owners' cart items may go.
    // Deleting every cart item not touched for 7 days empties the carts of
    // people who simply have not shopped this week.
    const expiredAbandonedCarts = await prisma.abandoned_carts.findMany({
      where: {
        emailOptOut: false,
        createdAt: {
          lt: sevenDaysAgo
        }
      },
      select: { userId: true }
    });
    const abandonedUserIds = expiredAbandonedCarts.map((cart) => cart.userId);

    const deleteResult = await prisma.abandoned_carts.deleteMany({
      where: {
        emailOptOut: false,
        createdAt: {
          lt: sevenDaysAgo
        }
      }
    });

    // Also clean up those users' cart items older than 7 days
    const cartItemsDeleteResult = abandonedUserIds.length === 0
      ? { count: 0 }
      : await prisma.cart_items.deleteMany({
          where: {
            userId: { in: abandonedUserIds },
            createdAt: {
              lt: sevenDaysAgo
            },

            updatedAt: {
              lt: sevenDaysAgo
            }
          }
        });
    
    // Cart lines whose product is deleted or gone. The cart GET used to delete
    // these on read, which made a GET change state; the write paths now prune
    // their own buyer's lines (pruneDeadCartLines) and this covers everyone who
    // has not written since. Filtered out of the cart response meanwhile, so an
    // orphaned line is invisible until it goes.
    // The sweep must not take the audit row with it: the cart and abandoned-cart
    // deletes above have already happened, and a throw here would lose the record
    // of them. Its own failure goes into the same row instead.
    let orphanedLinesDeleted: number | null = null;
    let orphanSweepError: string | null = null;
    try {
      orphanedLinesDeleted = await sweepOrphanedCartLines();
    } catch (error: any) {
      orphanSweepError = error?.message ?? String(error);
    }

    const processingTime = Date.now() - startTime;
    
    cronAuditLog('weekly_cleanup', 'completed', {
      jobId,
      abandonedCartsDeleted: deleteResult.count,
      cartItemsDeleted: cartItemsDeleteResult.count,
      orphanedLinesDeleted,
      orphanSweepError,
      cutoffDate: sevenDaysAgo.toISOString(),
      processingTimeMs: processingTime
    }, true);
    
    // Critical logging for monitoring
    if (deleteResult.count > 0) {
      console.log(`Weekly cleanup: Deleted ${deleteResult.count} abandoned carts older than 7 days`);
    }
    
  } catch (error: any) {
    const processingTime = Date.now() - startTime;
    console.error('CRITICAL: Error in weekly cleanup job:', error);
    cronAuditLog('weekly_cleanup', 'failed', {
      jobId,
      error: error.message,
      cutoffDate: sevenDaysAgo.toISOString(),
      processingTimeMs: processingTime
    }, false, error.message);
  }
}, {
  timezone: "UTC"
});

// ===== JOB 4: MONTHLY DEEP CLEANUP (30+ DAYS OLD) =====
// Runs on the 1st of every month at 4:00 AM UTC to delete any remaining carts older than 30 days
const monthlyDeepCleanupJob = scheduleJob('cart-monthly-cleanup', '0 4 1 * *', async () => {
  if (!(await acquireCronLock('cart-monthly-cleanup', 27 * 24 * 60 * 60 * 1000))) return;
  const startTime = Date.now();
  const jobId = `monthly_cleanup_${Date.now()}`;
  const thirtyDaysAgo = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);
  
  try {
    cronAuditLog('monthly_deep_cleanup', 'started', { 
      jobId, 
      cutoffDate: thirtyDaysAgo.toISOString() 
    }, true);
    
    // Deep cleanup: Remove any carts older than 30 days (safety net)
    const deleteResult = await prisma.abandoned_carts.deleteMany({
      where: {
        emailOptOut: false,
        createdAt: {
          lt: thirtyDaysAgo
        }
      }
    });
    
    // Clean up orphaned cart items. The cutoff is the last ACTIVITY, not
    // creation: an old cart the buyer still touches is live, and deleting
    // it by createdAt wiped exactly those carts.
    const cartItemsDeleteResult = await prisma.cart_items.deleteMany({
      where: {
        updatedAt: {
          lt: thirtyDaysAgo
        }
      }
    });
    
    // Clean up orphaned abandoned_carts records (users with no cart items)
    const orphanedAbandonedCartsResult = await prisma.abandoned_carts.deleteMany({
      where: {
        emailOptOut: false,
        createdAt: {
          lt: thirtyDaysAgo
        },
        user: {
          cartItems: {
            none: {}
          }
        }
      }
    });
    
    const processingTime = Date.now() - startTime;
    
    cronAuditLog('monthly_deep_cleanup', 'completed', {
      jobId,
      abandonedCartsDeleted: deleteResult.count,
      cartItemsDeleted: cartItemsDeleteResult.count,
      orphanedAbandonedCartsDeleted: orphanedAbandonedCartsResult.count,
      cutoffDate: thirtyDaysAgo.toISOString(),
      processingTimeMs: processingTime
    }, true);
    
    // Critical logging for monitoring
    const totalDeleted = deleteResult.count + cartItemsDeleteResult.count + orphanedAbandonedCartsResult.count;
    if (totalDeleted > 0) {
      console.log(`Monthly deep cleanup: Deleted ${totalDeleted} total records older than 30 days`);
    }
    
  } catch (error: any) {
    const processingTime = Date.now() - startTime;
    console.error('CRITICAL: Error in monthly deep cleanup job:', error);
    cronAuditLog('monthly_deep_cleanup', 'failed', {
      jobId,
      error: error.message,
      cutoffDate: thirtyDaysAgo.toISOString(),
      processingTimeMs: processingTime
    }, false, error.message);
  }
}, {
  timezone: "UTC"
});

// Initialize and log all cron jobs
console.log('Abandoned cart cron jobs initialized:');
console.log('Daily reminders: Every day at 10:00 AM UTC');
console.log('Follow-up reminders: Every 3 days at 2:00 PM UTC');
console.log('Weekly cleanup: Every Sunday at 3:00 AM UTC (>7 days)');
console.log('Monthly deep cleanup: 1st of month at 4:00 AM UTC (>30 days)');

export { 
  dailyReminderJob, 
  followUpReminderJob, 
  weeklyCleanupJob, 
  monthlyDeepCleanupJob 
};
