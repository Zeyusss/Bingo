import { Request, Response, NextFunction } from 'express';


interface RateLimitOptions {
  windowMs: number; 
  maxRequests: number; 
  message?: string;
  skipSuccessfulRequests?: boolean;
}

export const createRateLimiter = (options: RateLimitOptions) => {
  const {
    windowMs,
    maxRequests,
    message = 'Too many requests, please try again later.',
    skipSuccessfulRequests = false
  } = options;

  // each limiter keeps its own counts, so one route cannot use up another route's allowance
  const requestCounts = new Map<string, { count: number; resetTime: number; windowStart: number }>();

  setInterval(() => {
    const now = Date.now();
    for (const [key, data] of requestCounts.entries()) {
      if (now - data.windowStart > windowMs) {
        requestCounts.delete(key);
      }
    }
  }, windowMs).unref();

  return (req: Request, res: Response, next: NextFunction) => {
    try {
      const clientId = `${req.ip || req.connection.remoteAddress}:${req.get('User-Agent') || 'unknown'}`;
      const now = Date.now();
      
      let clientData = requestCounts.get(clientId);
      if (!clientData || now > clientData.resetTime) {
        clientData = {
          count: 0,
          resetTime: now + windowMs,
          windowStart: now,
        };
        requestCounts.set(clientId, clientData);
      }
      
      if (clientData.count >= maxRequests) {
        const resetTimeSeconds = Math.ceil((clientData.resetTime - now) / 1000);
        
        res.set({
          'X-RateLimit-Limit': maxRequests.toString(),
          'X-RateLimit-Remaining': '0',
          'X-RateLimit-Reset': Math.ceil(clientData.resetTime / 1000).toString(),
          'Retry-After': resetTimeSeconds.toString()
        });
        
        return res.status(429).json({
          success: false,
          message,
          retryAfter: resetTimeSeconds
        });
      }
      
      if (!skipSuccessfulRequests) {
        clientData.count++;
      }
      
      res.set({
        'X-RateLimit-Limit': maxRequests.toString(),
        'X-RateLimit-Remaining': (maxRequests - clientData.count).toString(),
        'X-RateLimit-Reset': Math.ceil(clientData.resetTime / 1000).toString()
      });
      
      if (skipSuccessfulRequests) {
        const originalSend = res.json;
        res.json = function(body: any) {
          if (res.statusCode >= 400) {
            clientData!.count++;
          }
          return originalSend.call(this, body);
        };
      }
      
      return next();
    } catch (error) {
      console.error('Rate limiter error:', error);
      return next(); 
    }
  };
};


export const searchRateLimiter = createRateLimiter({
  windowMs: 60 * 1000,
  maxRequests: 100, 
  message: 'Too many search requests. Please wait a moment before searching again.',
  skipSuccessfulRequests: true
});

export const suggestionsRateLimiter = createRateLimiter({
  windowMs: 60 * 1000, 
  maxRequests: 200,
  message: 'Too many suggestion requests. Please slow down your typing.',
  skipSuccessfulRequests: true
});

export const filtersRateLimiter = createRateLimiter({
  windowMs: 5 * 60 * 1000, 
  maxRequests: 50, 
  message: 'Too many filter requests. Please wait before requesting filters again.'
});

// popular searches load on every page, so they get their own, larger allowance.
// RATE_LIMIT_POPULAR_SEARCHES_MAX overrides it for CI, where one browser IP walks
// dozens of pages a minute (a 429 here failed the UI flows on a fast runner).
const popularMaxFromEnv = (() => {
  const v = parseInt(process.env.RATE_LIMIT_POPULAR_SEARCHES_MAX || "", 10);
  return Number.isFinite(v) && v > 0 ? v : 120;
})();

export const popularSearchesRateLimiter = createRateLimiter({
  windowMs: 60 * 1000,
  maxRequests: popularMaxFromEnv,
  message: 'Too many requests. Please wait a moment and try again.',
});

/** Applies to all product-service HTTP traffic (direct :6002 access). */
// Default is the production limit; environments (CI, staging) override with
// RATE_LIMIT_PRODUCT_SERVICE_MAX instead of the tests masking their 429s.
const maxFromEnv = (() => {
  const v = parseInt(process.env.RATE_LIMIT_PRODUCT_SERVICE_MAX || "", 10);
  return Number.isFinite(v) && v > 0 ? v : 200;
})();

export const globalRateLimiter = createRateLimiter({
  windowMs: 60 * 1000,
  maxRequests: maxFromEnv,
  message: 'Too many requests. Please try again later.',
});
