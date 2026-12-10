import { Request, Response } from 'express';
import { isAuthenticUnsubscribeToken, isValidUnsubscribeToken } from '@packages/utils/unsubscribe-token';
import {
  sendInvalidLinkPage,
  sendUnsubscribeFailedPage,
  sendAlreadyUnsubscribedPage,
  type InvalidLinkState,
  sendUnsubscribedPage,
  sendUnsubscribePage,
  confirmForm,
} from '../views/unsubscribe-page';
import prisma from '@packages/libs/prisma';
import { 
  getAbandonedCarts,
  getAbandonedCartsPage,
  processAbandonedCarts, 
  getAbandonedCartStats,
  sendAbandonedCartEmail,
  trackAbandonedCart,
  optOutOfCartEmails,
  hasOptedOut,
  removeAbandonedCartRecord,
  type AbandonedCartEmailResult
} from '../services/abandoned-cart.service';
import { pathParam } from "@packages/middleware/params";

// What a send actually answered, in three words rather than two flags. The
// service reports two facts and they are not independent: a buyer who opted out is
// not a send whose record failed, and the response used to state the second for
// both - so an admin was told an email went to a buyer who had asked not to be
// written to, while nothing was sent and no reminder was coming.
type AbandonedCartSendOutcome = 'opted_out' | 'sent_recorded' | 'sent_unrecorded';

const sendOutcome = (result: AbandonedCartEmailResult): AbandonedCartSendOutcome =>
  !result.sent ? 'opted_out' : result.stampRecorded ? 'sent_recorded' : 'sent_unrecorded';

// Rate limiting store (in production, use Redis)
const rateLimitStore = new Map<string, { count: number; resetTime: number }>();

// Audit logging helper
const auditLog = (action: string, userId: string, details: any, success: boolean, error?: string) => {
  const logEntry = {
    timestamp: new Date().toISOString(),
    action,
    userId,
    details,
    success,
    error,
    service: 'abandoned-cart'
  };
  console.log(`🔍 AUDIT: ${JSON.stringify(logEntry)}`);
  // In production: send to logging service (e.g., Winston, DataDog, etc.)
};

// Rate limiting helper
const checkRateLimit = (key: string, maxRequests: number, windowMs: number): { allowed: boolean; resetTime?: number } => {
  const now = Date.now();
  const record = rateLimitStore.get(key);
  
  if (!record || now > record.resetTime) {
    rateLimitStore.set(key, { count: 1, resetTime: now + windowMs });
    return { allowed: true };
  }
  
  if (record.count >= maxRequests) {
    return { allowed: false, resetTime: record.resetTime };
  }
  
  record.count++;
  return { allowed: true };
};

// Input validation helper
const validateUserId = (userId: string): { valid: boolean; error?: string } => {
  if (!userId) {
    return { valid: false, error: 'User ID is required' };
  }
  if (typeof userId !== 'string') {
    return { valid: false, error: 'User ID must be a string' };
  }
  if (userId.length < 10 || userId.length > 50) {
    return { valid: false, error: 'User ID must be between 10 and 50 characters' };
  }
  if (!/^[a-zA-Z0-9]+$/.test(userId)) {
    return { valid: false, error: 'User ID contains invalid characters' };
  }
  return { valid: true };
};

// Track abandoned cart (Frontend endpoint)
export const trackAbandonedCartController = async (req: Request, res: Response) => {
  try {
    const cartData = req.body;
    const userId = (req as any).user?.id;

    if (!userId || !cartData.items || !Array.isArray(cartData.items)) {
      return res.status(400).json({
        success: false,
        message: 'Invalid cart data provided'
      });
    }

    const result = await trackAbandonedCart(userId, cartData.items);

    return res.status(200).json({
      success: true,
      message: 'Abandoned cart tracked successfully',
      data: result
    });
  } catch (error: any) {
    console.error('Error tracking abandoned cart:', error);
    return res.status(500).json({
      success: false,
      message: 'Failed to track abandoned cart'
    });
  }
};


// hours must be a sane lookback window. A negative or zero value used to
// invert the threshold and match every live cart in the database.
const parseHoursThreshold = (raw: unknown): number | null => {
  if (raw === undefined) return 24;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed <= 0 || parsed > 720) return null;
  return parsed;
};

// Get all abandoned carts (Admin endpoint)
export const getAllAbandonedCarts = async (req: Request, res: Response) => {
  try {
    const hoursThreshold = parseHoursThreshold(req.query.hours);
    if (hoursThreshold === null) {
      return res.status(400).json({
        success: false,
        message: 'hours must be a number greater than 0 and at most 720'
      });
    }
    const page = Math.max(1, parseInt(req.query.page as string) || 1);
    const limit = Math.min(100, Math.max(1, parseInt(req.query.limit as string) || 10));
    const search = req.query.search as string || '';
    const filter = req.query.filter as string || 'all';

    // Paginate BEFORE loading: only the requested page's carts are read
    // with their products and users, not every stale cart in the database.
    const { carts: paginatedCarts, totalItems, excluded } = await getAbandonedCartsPage({
      hoursThreshold,
      page,
      limit,
      search,
      filter,
    });
    const totalPages = Math.ceil(totalItems / limit);

    return res.status(200).json({
      success: true,
      data: paginatedCarts,
      totalItems,
      excluded,
      totalPages,
      currentPage: page,
      itemsPerPage: limit,
      hasNext: page < totalPages,
      hasPrev: page > 1,
      message: `Found ${totalItems} abandoned carts`
    });
  } catch (error: any) {
    console.error('Error fetching abandoned carts:', error);
    return res.status(500).json({
      success: false,
      message: 'Failed to fetch abandoned carts'
    });
  }
};

// Process abandoned carts and send emails (Admin endpoint)
export const processAbandonedCartsController = async (req: Request, res: Response) => {
  try {
    const result = await processAbandonedCarts();

    return res.status(200).json({
      success: true,
      data: result,
      message: `Processed abandoned carts. Sent: ${result.sent}, Errors: ${result.errors}`
    });
  } catch (error: any) {
    console.error('Error processing abandoned carts:', error);
    return res.status(500).json({
      success: false,
      message: 'Failed to process abandoned carts'
    });
  }
};

// Get abandoned cart statistics (Admin dashboard)
export const getAbandonedCartStatsController = async (req: Request, res: Response) => {
  try {
    const hoursThreshold = parseHoursThreshold(req.query.hours);
    if (hoursThreshold === null) {
      return res.status(400).json({
        success: false,
        message: 'hours must be a number greater than 0 and at most 720'
      });
    }
    const stats = await getAbandonedCartStats(hoursThreshold);

    return res.status(200).json({
      success: true,
      data: {
        totalCarts: stats.totalAbandonedCarts,
        totalValue: stats.totalAbandonedValue,
        emailsSent: stats.emailsSent,
        recoveryRate: stats.recoveryRate
      },
      message: 'Abandoned cart statistics retrieved successfully'
    });
  } catch (error: any) {
    console.error('Error getting abandoned cart stats:', error);
    return res.status(500).json({
      success: false,
      message: 'Failed to get abandoned cart statistics'
    });
  }
};

// Send test abandoned cart email (Admin endpoint)
export const sendTestAbandonedCartEmail = async (req: Request, res: Response) => {
  try {
    const { userId } = req.body;

    if (!userId) {
      return res.status(400).json({
        success: false,
        message: 'User ID is required'
      });
    }

    // Get user's current cart
    const abandonedCarts = await getAbandonedCarts(0); 
    const userCart = abandonedCarts.find(cart => cart.userId === userId);

    if (!userCart) {
      return res.status(404).json({
        success: false,
        message: 'No cart found for this user'
      });
    }

    const result = sendOutcome(await sendAbandonedCartEmail(userCart));

    return res.status(200).json({
      success: true,
      // Three answers, not two: the email went out and the record landed; it went
      // out and the record did not; or nothing was sent because the buyer opted
      // out. The last one used to be told as the second, so an admin read that an
      // email had been sent to a buyer who had asked not to be written to.
      message:
        result === 'opted_out'
          ? 'Test abandoned cart email was not sent: the buyer opted out of cart emails'
          : result === 'sent_unrecorded'
            ? 'Test abandoned cart email was sent, but the record of it could not be updated, so the buyer may be sent a second reminder'
            : 'Test abandoned cart email sent successfully',
      outcome: result,
      data: { sent: result !== 'opted_out', stampRecorded: result === 'sent_recorded' }
    });
  } catch (error: any) {
    console.error('Error sending test abandoned cart email:', error);
    return res.status(500).json({
      success: false,
      message: 'Failed to send test email'
    });
  }
};



// Automated trigger for specific user (Used by cron jobs and automated systems)
export const triggerAbandonedCartEmailForUser = async (req: Request, res: Response) => {
  const startTime = Date.now();
  const userId = pathParam(req, "userId");
  const clientIP = req.ip || req.connection.remoteAddress || 'unknown';
  const userAgent = req.get('User-Agent') || 'unknown';
  
  try {
    // Input validation
    const validation = validateUserId(userId);
    if (!validation.valid) {
      auditLog('automated_trigger_failed', userId || 'unknown', { reason: 'validation_error', error: validation.error }, false, validation.error);
      return res.status(400).json({
        success: false,
        message: validation.error,
        code: 'INVALID_INPUT',
        timestamp: new Date().toISOString()
      });
    }

    // Rate limiting for automated systems (stricter)
    const rateLimitKey = `automated:${clientIP}:${userId}`;
    const rateLimit = checkRateLimit(rateLimitKey, 5, 60 * 60 * 1000); // 5 requests per hour
    if (!rateLimit.allowed) {
      auditLog('automated_trigger_rate_limited', userId, { clientIP, userAgent }, false, 'Rate limit exceeded');
      const retryAfter = Math.ceil((rateLimit.resetTime! - Date.now()) / 1000);
      res.setHeader('Retry-After', String(retryAfter));
      return res.status(429).json({
        status: 'error',
        message: 'Rate limit exceeded. Maximum 5 requests per hour for automated systems.',
        code: 'rate_limited',
        timestamp: new Date().toISOString()
      });
    }

    auditLog('automated_trigger_started', userId, { clientIP, userAgent }, true);

    // Use restrictive threshold for automated systems (24 hours max)
    const abandonedCarts = await getAbandonedCarts(24);
    const userCart = abandonedCarts.find(cart => cart.userId === userId);

    if (!userCart) {
      auditLog('automated_trigger_no_cart', userId, { searchThreshold: '24 hours' }, false, 'No cart found');
      return res.status(404).json({
        success: false,
        message: 'No abandoned cart found for this user within the last 24 hours',
        code: 'CART_NOT_FOUND',
        timestamp: new Date().toISOString()
      });
    }

    // Enhanced spam protection with database transaction
    const existingRecord = await prisma.abandoned_carts.findUnique({
      where: { userId: userCart.userId }
    });

    if (existingRecord?.emailSentAt) {
      const hoursSinceLastEmail = (Date.now() - existingRecord.emailSentAt.getTime()) / (1000 * 60 * 60);
      if (hoursSinceLastEmail < 24) {
        auditLog('automated_trigger_spam_prevented', userId, { 
          hoursSinceLastEmail: hoursSinceLastEmail.toFixed(2),
          lastEmailSent: existingRecord.emailSentAt.toISOString()
        }, false, 'Spam prevention');
        // Not traffic shaping: a 24-hour cooldown on one email, so the code
        // stays specific. The number goes in the header like every other 429.
        res.setHeader('Retry-After', String(Math.ceil((24 - hoursSinceLastEmail) * 3600)));
        return res.status(429).json({
          status: 'error',
          message: `Email was already sent ${hoursSinceLastEmail.toFixed(1)} hours ago. Minimum 24 hours between emails.`,
          code: 'EMAIL_COOLDOWN_ACTIVE',
          lastEmailSent: existingRecord.emailSentAt.toISOString(),
          timestamp: new Date().toISOString()
        });
      }
    }

    // Validate cart data before sending
    if (!userCart.userEmail || !userCart.cartItems || userCart.cartItems.length === 0) {
      auditLog('automated_trigger_invalid_cart', userId, { 
        hasEmail: !!userCart.userEmail,
        itemCount: userCart.cartItems?.length || 0
      }, false, 'Invalid cart data');
      return res.status(422).json({
        success: false,
        message: 'Cart data is incomplete or invalid',
        code: 'INVALID_CART_DATA',
        timestamp: new Date().toISOString()
      });
    }

    // Send email with error handling
    const result = sendOutcome(await sendAbandonedCartEmail(userCart));

    const processingTime = Date.now() - startTime;
    auditLog('automated_trigger_success', userId, {
      userEmail: userCart.userEmail,
      cartValue: userCart.totalAmount,
      itemCount: userCart.cartItems.length,
      stampRecorded: result === 'sent_recorded',
      outcome: result,
      processingTimeMs: processingTime
    }, true);

    return res.status(200).json({
      success: true,
      message:
        result === 'opted_out'
          ? `No recovery email was sent to ${userCart.userEmail}: the buyer opted out of cart emails`
          : result === 'sent_unrecorded'
            ? `Recovery email sent to ${userCart.userEmail}, but the record of it could not be updated, so the buyer may be sent a second reminder`
            : `Recovery email sent successfully to ${userCart.userEmail}`,
      outcome: result,
      stampRecorded: result === 'sent_recorded',
      data: {
        userId: userCart.userId,
        userEmail: userCart.userEmail,
        cartValue: userCart.totalAmount,
        itemCount: userCart.cartItems.length,
        processingTime: `${processingTime}ms`,
        timestamp: new Date().toISOString()
      },
      metadata: {
        source: 'automated_system',
        version: '1.0.0'
      }
    });
  } catch (error: any) {
    const processingTime = Date.now() - startTime;
    console.error('Error triggering automated abandoned cart email:', error);
    auditLog('automated_trigger_error', userId || 'unknown', {
      error: error.message,
      processingTimeMs: processingTime
    }, false, error.message);
    
    return res.status(500).json({
      success: false,
      message: 'Internal server error occurred while processing the request',
      code: 'INTERNAL_SERVER_ERROR',
      requestId: `req_${Date.now()}_${Math.random().toString(36).substr(2, 9)}`,
      timestamp: new Date().toISOString(),
      ...(process.env.NODE_ENV === 'development' && { error: error.message })
    });
  }
};

// Admin manual override trigger (Used by admin UI for manual intervention)
export const adminForceAbandonedCartEmail = async (req: Request, res: Response) => {
  const startTime = Date.now();
  const userId = pathParam(req, "userId");
  const clientIP = req.ip || req.connection.remoteAddress || 'unknown';
  const userAgent = req.get('User-Agent') || 'unknown';
  const adminUser = (req as any).user?.id || 'unknown'; // Assuming auth middleware adds user info
  
  try {
    // Input validation
    const validation = validateUserId(userId);
    if (!validation.valid) {
      auditLog('admin_trigger_failed', userId || 'unknown', { 
        reason: 'validation_error', 
        error: validation.error,
        adminUser,
        clientIP 
      }, false, validation.error);
      return res.status(400).json({
        success: false,
        message: validation.error,
        code: 'INVALID_INPUT',
        timestamp: new Date().toISOString()
      });
    }

    // Rate limiting for admin (more permissive but still protected)
    const rateLimitKey = `admin:${clientIP}:${adminUser}`;
    const rateLimit = checkRateLimit(rateLimitKey, 20, 60 * 60 * 1000); // 20 requests per hour for admin
    if (!rateLimit.allowed) {
      auditLog('admin_trigger_rate_limited', userId, { 
        adminUser, 
        clientIP, 
        userAgent 
      }, false, 'Admin rate limit exceeded');
      const retryAfter = Math.ceil((rateLimit.resetTime! - Date.now()) / 1000);
      res.setHeader('Retry-After', String(retryAfter));
      return res.status(429).json({
        status: 'error',
        message: 'Admin rate limit exceeded. Maximum 20 requests per hour.',
        code: 'rate_limited',
        timestamp: new Date().toISOString()
      });
    }

    auditLog('admin_trigger_started', userId, { 
      adminUser, 
      clientIP, 
      userAgent,
      action: 'force_email_trigger'
    }, true);

    // Try multiple thresholds to find the cart - admin can access older carts
    let userCart = null;
    let foundThreshold = 0;
    const thresholds = [0, 24, 168, 720]; // immediate, 1 day, 1 week, 1 month
    
    for (const hours of thresholds) {
      const abandonedCarts = await getAbandonedCarts(hours);
      userCart = abandonedCarts.find(cart => cart.userId === userId);
      
      if (userCart) {
        foundThreshold = hours;
        break;
      }
    }

    if (!userCart) {
      auditLog('admin_trigger_no_cart', userId, { 
        adminUser,
        searchThresholds: thresholds,
        reason: 'cart_not_found'
      }, false, 'No cart found');
      return res.status(404).json({
        success: false,
        message: 'No abandoned cart found for this user. The user may not have any items in their cart or the cart may be too old.',
        code: 'CART_NOT_FOUND',
        searchedThresholds: thresholds.map(h => `${h} hours`),
        timestamp: new Date().toISOString()
      });
    }

    // Validate cart data before sending
    if (!userCart.userEmail || !userCart.cartItems || userCart.cartItems.length === 0) {
      auditLog('admin_trigger_invalid_cart', userId, { 
        adminUser,
        hasEmail: !!userCart.userEmail,
        itemCount: userCart.cartItems?.length || 0,
        cartData: userCart
      }, false, 'Invalid cart data');
      return res.status(422).json({
        success: false,
        message: 'Cart data is incomplete or invalid',
        code: 'INVALID_CART_DATA',
        details: {
          hasEmail: !!userCart.userEmail,
          itemCount: userCart.cartItems?.length || 0
        },
        timestamp: new Date().toISOString()
      });
    }

    // Check recent email history but allow admin override
    const existingRecord = await prisma.abandoned_carts.findUnique({
      where: { userId: userCart.userId }
    });

    let emailHistory = null;
    let warningMessage = '';
    if (existingRecord?.emailSentAt) {
      const hoursSinceLastEmail = (Date.now() - existingRecord.emailSentAt.getTime()) / (1000 * 60 * 60);
      warningMessage = ` (Previous email sent ${hoursSinceLastEmail.toFixed(1)} hours ago)`;
      emailHistory = {
        lastEmailSent: existingRecord.emailSentAt.toISOString(),
        hoursSinceLastEmail: hoursSinceLastEmail.toFixed(2),
        isOverride: hoursSinceLastEmail < 24
      };
    }

    // Send email with comprehensive error handling
    let result: AbandonedCartSendOutcome = 'sent_recorded';
    try {
      result = sendOutcome(await sendAbandonedCartEmail(userCart));
    } catch (emailError: any) {
      auditLog('admin_trigger_email_failed', userId, {
        adminUser,
        userEmail: userCart.userEmail,
        emailError: emailError.message,
        cartValue: userCart.totalAmount
      }, false, `Email sending failed: ${emailError.message}`);
      
      return res.status(502).json({
        success: false,
        message: 'Failed to send email due to email service error',
        code: 'EMAIL_SERVICE_ERROR',
        timestamp: new Date().toISOString(),
        ...(process.env.NODE_ENV === 'development' && { error: emailError.message })
      });
    }
    
    const processingTime = Date.now() - startTime;
    auditLog('admin_trigger_success', userId, {
      adminUser,
      userEmail: userCart.userEmail,
      cartValue: userCart.totalAmount,
      itemCount: userCart.cartItems.length,
      foundThreshold: `${foundThreshold} hours`,
      emailHistory,
      stampRecorded: result === 'sent_recorded',
      outcome: result,
      processingTimeMs: processingTime
    }, true);

    return res.status(200).json({
      success: true,
      message:
        result === 'opted_out'
          ? `No recovery email was sent to ${userCart.userEmail}: the buyer opted out of cart emails${warningMessage}`
          : result === 'sent_unrecorded'
            ? `Admin recovery email sent to ${userCart.userEmail}, but the record of it could not be updated, so the buyer may be sent a second reminder${warningMessage}`
            : `Admin recovery email sent successfully to ${userCart.userEmail}${warningMessage}`,
      outcome: result,
      stampRecorded: result === 'sent_recorded',
      data: {
        userId: userCart.userId,
        userEmail: userCart.userEmail,
        cartValue: userCart.totalAmount,
        itemCount: userCart.cartItems.length,
        lastUpdated: userCart.lastUpdated,
        foundThreshold: `${foundThreshold} hours`,
        processingTime: `${processingTime}ms`,
        timestamp: new Date().toISOString(),
        adminOverride: true,
        ...(emailHistory && { emailHistory })
      },
      metadata: {
        source: 'admin_override',
        adminUser,
        version: '1.0.0'
      }
    });
  } catch (error: any) {
    const processingTime = Date.now() - startTime;
    console.error('Error in admin abandoned cart email trigger:', error);
    auditLog('admin_trigger_error', userId || 'unknown', {
      adminUser,
      error: error.message,
      processingTimeMs: processingTime
    }, false, error.message);
    
    return res.status(500).json({
      success: false,
      message: 'Internal server error occurred while processing admin request',
      code: 'INTERNAL_SERVER_ERROR',
      requestId: `admin_req_${Date.now()}_${Math.random().toString(36).substr(2, 9)}`,
      timestamp: new Date().toISOString(),
      ...(process.env.NODE_ENV === 'development' && { error: error.message })
    });
  }
};

// Manual test endpoint to verify abandoned cart processing (Admin endpoint)
export const testAbandonedCartProcessing = async (req: Request, res: Response) => {
  const startTime = Date.now();
  const requestId = `test_${Date.now()}_${Math.random().toString(36).substr(2, 9)}`;
  const adminUser = (req as any).user?.id || 'unknown';
  const clientIP = req.ip || req.connection.remoteAddress || 'unknown';
  
  try {
    auditLog('test_processing_started', 'system', { 
      adminUser, 
      clientIP, 
      requestId 
    }, true);
    
    const result = await processAbandonedCarts();
    const processingTime = Date.now() - startTime;
    
    auditLog('test_processing_success', 'system', {
      adminUser,
      emailsSent: result.sent,
      errors: result.errors,
      processingTimeMs: processingTime,
      requestId
    }, true);
    
    return res.status(200).json({
      success: true,
      message: 'Abandoned cart processing test completed successfully',
      data: {
        emailsSent: result.sent,
        errors: result.errors,
        processingTime: `${processingTime}ms`,
        timestamp: new Date().toISOString(),
        requestId
      },
      metadata: {
        source: 'admin_test',
        adminUser,
        version: '1.0.0'
      }
    });
  } catch (error: any) {
    const processingTime = Date.now() - startTime;
    console.error('Error in test abandoned cart processing:', error);
    auditLog('test_processing_error', 'system', {
      adminUser,
      error: error.message,
      stack: error.stack,
      processingTimeMs: processingTime,
      requestId
    }, false, error.message);
    
    return res.status(500).json({
      success: false,
      message: 'Failed to test abandoned cart processing',
      code: 'TEST_PROCESSING_ERROR',
      requestId,
      timestamp: new Date().toISOString(),
      ...(process.env.NODE_ENV === 'development' && { error: error.message })
    });
  }
};


// A logged in user stops cart reminder emails for their own account.
//
// One-click unsubscribe from an email link (no login): the link carries a signed
// token, see packages/utils/unsubscribe-token.ts.
//
// Row 1691: this used to write on the GET. Anything that follows links - a
// corporate mail scanner, a link previewer, an antivirus resolving URLs before
// delivery - revoked the buyer's consent without a click, and nothing in the
// system would ever show why. The GET now only renders a page that asks; the
// POST below is the one that writes, and the buyer's click is the only thing
// that carries the token back.
//
// The confirm form posts both fields. The query fallback is for a request that
// arrives without a body (a caller posting the link's own URL); the token is
// checked either way before anything writes.
const readUnsubscribeLinkFields = (req: any): { userId: string; token: string } => {
  const body = req.body || {};
  const query = req.query || {};
  const field = (key: string) => String((body[key] !== undefined ? body[key] : query[key]) || "");
  return { userId: field("userId"), token: field("token") };
};

// The opt-out state, for the pages that describe it. Three answers, because a page that
// cannot read the record must not guess in either direction.
//
// Called only when the request's token has verified, and that ordering is the point: the
// state is a fact about one account, and reading it for an id nobody has vouched for would
// let anyone with a well-formed id and a tampered token learn whether that account has
// opted out. The signature check is what makes the id trustworthy; the expiry check is a
// separate question, and an expired but authentic link still earns the read.
const readUnsubscribeState = async (userId: string): Promise<InvalidLinkState> => {
  try {
    return (await hasOptedOut(userId)) ? "opted-out" : "still-subscribed";
  } catch (error) {
    // The read and the write share one record, so a failed read usually means a failed
    // write: the confirm page's POST then answers with the failed page, which is true.
    const message = error instanceof Error ? error.message : 'unknown error';
    console.error('unsubscribe link state read failed:', message);
    return "unknown";
  }
};

// GET: read the state and say the true thing. Every link in every email already sent
// points here, so it has to keep answering for old links - it just stops acting on them.
//
// Row 1691, second half: this used to ask everyone. Someone whose reminders had already
// stopped read "Stop cart reminder emails?" and was offered a button to stop what had
// stopped - a page describing an action as pending when nothing was pending, with a
// write behind the only control on it. The state is read here and the page answers for
// it; nothing on this path writes.
export const unsubscribeByLinkController = async (req: any, res: Response) => {
  const { userId, token } = readUnsubscribeLinkFields(req);
  const wellFormedId = /^[0-9a-fA-F]{24}$/.test(userId);
  // The invalid-link page needs the state too - it used to tell everyone they were "still
  // getting cart reminder emails", and the person most likely to reach it is someone who
  // opted out and clicked an older link. So the state is read for an expired link as well
  // as a live one, but only once the signature has vouched for the id: a tampered token
  // gets the neutral sentence and no read at all.
  const authentic = wellFormedId && isAuthenticUnsubscribeToken(userId, token);
  const state = authentic ? await readUnsubscribeState(userId) : "unknown";
  if (!wellFormedId || !isValidUnsubscribeToken(userId, token)) {
    return sendInvalidLinkPage(res, state);
  }
  if (state === "opted-out") {
    return sendAlreadyUnsubscribedPage(res);
  }
  return sendUnsubscribePage(res, "Stop cart reminder emails?", confirmForm(userId, token));
};

// POST: the only place a link writes the opt-out.
export const confirmUnsubscribeByLinkController = async (req: any, res: Response) => {
  const { userId, token } = readUnsubscribeLinkFields(req);
  const wellFormedId = /^[0-9a-fA-F]{24}$/.test(userId);
  // The signature verdict is taken here, outside the try, because the catch reads the
  // record and may only do that for an id the signature vouched for. Taken inside the try
  // it is one throw away from the same oracle the GET had: the catch answers anything the
  // block raises, not only a failed write, so a throw from rendering the invalid page
  // itself would land in a catch that reads - and describe an account on a token nobody
  // signed.
  const authentic = wellFormedId && isAuthenticUnsubscribeToken(userId, token);
  try {
    if (!authentic || !isValidUnsubscribeToken(userId, token)) {
      // The page this returns says something about whether emails are arriving, so it
      // reads the state - but only behind the signature, for the same reason the GET does.
      return sendInvalidLinkPage(
        res,
        authentic ? await readUnsubscribeState(userId) : "unknown",
      );
    }
    await optOutOfCartEmails(userId);
    return sendUnsubscribedPage(res);
  } catch (error) {
    // The caught error can carry the request, and console output is captured
    // by the logger service: log the message, not the object.
    const message = error instanceof Error ? error.message : 'unknown error';
    console.error('unsubscribe-by-link error:', message);
    // The write failed, so nothing here knows the state: read it, and answer for it - but
    // only for an id the signature vouched for. A request that never reached the signature
    // gets the neutral page, which describes no account and touches no record.
    return sendUnsubscribeFailedPage(
      res,
      authentic ? await readUnsubscribeState(userId) : "unknown",
    );
  }
};

export const optOutOfCartEmailsController = async (req: any, res: Response) => {
  try {
    await optOutOfCartEmails(req.user.id);
    return res.status(200).json({ success: true });
  } catch (error) {
    console.error('opt-out error:', error);
    return res.status(500).json({ success: false, message: 'Could not save your choice' });
  }
};

// A logged in user clears their own reminder history.
export const removeAbandonedCartController = async (req: any, res: Response) => {
  try {
    await removeAbandonedCartRecord(req.user.id);
    return res.status(200).json({ success: true });
  } catch (error) {
    console.error('remove abandoned cart error:', error);
    return res.status(500).json({ success: false, message: 'Could not clear the reminder' });
  }
};
