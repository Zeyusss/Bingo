import { hasRouteCode, isRetryableRequest, isUpstreamFailure, type HttpErrorLike } from "@packages/utils/http/retry-policy";

export interface RequestOptions {
  priority?: 'high' | 'medium' | 'low';
  retries?: number;
  timeout?: number;
  deduplicationKey?: string;
  /**
   * A route that owns its own failure says so here: the page has a sentence for it
   * ("Could not delete the product"), and the shared 5xx and 429 toasts would put a
   * second, vaguer account of the same answer on screen - or, because the interceptor
   * marks what it toasts, take the page's sentence away entirely.
   *
   * The admin dashboard's request manager has carried this flag since its queue needed
   * it; the seller's is the same class with the same four options, so this is that flag
   * rather than a third way to ask for quiet.
   */
  quiet?: boolean;
  // Set by enqueue when the caller chose the retry count itself, which is how
  // a non-idempotent request says it is safe to repeat.
  explicitRetries?: boolean;
}

export interface QueuedRequest {
  id: string;
  url: string;
  config: any;
  options: RequestOptions;
  resolve: (value: any) => void;
  reject: (error: any) => void;
  timestamp: number;
  retryCount: number;
  /**
   * The last failure this request actually got from the server, kept across a re-queue so a
   * retry that is refused before it is sent can still fail with the answer the server gave.
   * Without it the breaker's own sentence replaced a route's 500 that named a code, and the
   * withdrawals panel could not see `RECORD_UNREADABLE` because the error it received had no
   * `response` at all (measured: six reads on that page, six breaker errors, no body).
   */
  lastError?: any;
}

export interface RequestManagerStatus {
  activeRequests: number;
  queuedRequests: number;
  isRateLimited: boolean;
  rateLimitResetTime?: number;
  averageResponseTime: number;
  successRate: number;
}


export enum CircuitState {
  CLOSED = 'CLOSED',     
  OPEN = 'OPEN',         
  HALF_OPEN = 'HALF_OPEN' 
}

interface CircuitBreakerConfig {
  failureThreshold: number;    
  recoveryTimeout: number;     
  successThreshold: number;    
  monitoringWindow: number;   
}

// How many times a failed request may be sent again.
//
// An explicit number wins, including 0: a caller that turns retries off means it.
// Otherwise only a method that is safe to repeat is retried by default. A POST
// that timed out may already have been acted on - an order placed, a refund
// issued - and sending it again duplicates the action, so retrying one is
// something the caller has to ask for.
export const IDEMPOTENT_METHODS = ['GET', 'HEAD', 'OPTIONS', 'PUT'];

// The retry budget for one failure: the caller's own number when it chose one,
// the default when this failure may be repeated at all, none otherwise.
export const retryBudgetFor = (
  options: { retries?: number; explicitRetries?: boolean },
  method: string | undefined,
  error: any,
  defaultRetries: number,
): number => {
  if (options.explicitRetries) return Math.max(0, options.retries ?? 0);
  return mayRepeat(method, error, false) ? defaultRetries : 0;
};

// Whether this request may be sent again by default. The policy is by method
// only: a POST or a DELETE must not be repeated - a retried create can make two
// products, a retried delete answers "not found" - so a non-idempotent request
// only retries when its caller asked for retries itself. The error is not
// consulted; the parameter is kept so call sites read the same.
//
// There is no "the request never left" allowance on purpose. This manager runs
// in the browser, where a request that never reached the server and one that
// was carried out but lost its response both arrive as the same ERR_NETWORK, so
// a rule that retried the first would also retry the second. A caller that knows
// its write is safe to repeat passes retries explicitly.
export const mayRepeat = (
  method: string | undefined,
  _error: unknown,
  explicitRetries: boolean,
): boolean => {
  const verb = String(method ?? 'GET').toUpperCase();
  if (IDEMPOTENT_METHODS.includes(verb)) return true;
  return explicitRetries;
};

export const resolveRetries = (
  config: { method?: string } | undefined,
  options: RequestOptions = {},
  defaultRetries = 3
): number => {
  if (options.retries !== undefined) return Math.max(0, options.retries);
  const method = String(config?.method || 'GET').toUpperCase();
  return IDEMPOTENT_METHODS.includes(method) ? defaultRetries : 0;
};

/**
 * Whether this failure is the kind a circuit breaker exists for.
 *
 * A breaker protects callers from a service that is not answering, so the question is whether
 * anything came back at all. An HTTP answer - any status - proves the service is up, and a
 * route's 500 is that route deciding something about this request: counting it here is how one
 * corrupt ledger row opened the breaker on the withdrawals page, five answered failures in
 * sixty seconds from three reads that retry, after which the breaker refused requests the
 * server would have answered.
 *
 * The trade this makes, stated: a service that fails by answering 500s with a code of its own
 * no longer trips the breaker. Nothing reaches it that a reader could act on sooner - the answer
 * is already in hand, and the page says what the route said - and the breaker's own remedy, a
 * short pause, would not change a route's decision. Transport failures, timeouts and a lost
 * response still count, because those are the only failures where waiting might help.
 *
 * The exception to that trade, and it is the same one the retry rule carries: a 500 whose code is
 * one of the package's catch-all names (`INTERNAL_SERVER_ERROR`, `DATABASE_ERROR`,
 * `SERVICE_UNAVAILABLE`) is not a route deciding anything, so it does count. A service that fails
 * by answering that way is exactly the outage this breaker is for, and treating the code as a
 * decision is what would leave it invisible - a generic sentence with a dead end, and a pause that
 * never comes. The exemption is exact and case-sensitive: a route that writes its own code in
 * another spelling is a route with something to say, and it stays a decision.
 */
export const breakerCountsFailure = (error: HttpErrorLike): boolean => {
  const status = error?.response?.status;
  // Nothing came back: the service is unreachable or the answer was lost.
  if (status == null) return true;
  // A 4xx is a decision about this request, not a sign the service is down.
  if (status < 500) return false;
  // A gateway failure is the outage this breaker is for, whatever prose its body carries.
  if (isUpstreamFailure(error)) return true;
  // Anything else with a 5xx counts unless the route marked it as its own decision with a code:
  // a pause cannot change a decision, and a body with prose and no code is not one.
  return !hasRouteCode(error);
};

/**
 * What a request rejects with when it is refused before it is sent.
 *
 * Its own last real answer wins over anything synthesized here. A retry that never reached the
 * server has learnt nothing new, and the caller's page can only act on what the server said: the
 * withdrawals panel reads `response.data.code` to decide whether a retry could ever clear the
 * failure, and a synthesized error carries no `response`, so a dead end rendered as a transient
 * failure with a Try again that could not work. `null` when the request has no answer of its
 * own, which is the arm that hands the page the breaker's sentence - and that sentence must not
 * read as a route's answer, so it names the breaker rather than any fault in the data.
 */
export const rejectionFor = (lastError: any, synthesized: any): any => lastError ?? synthesized;

class RequestManager {
  private queue: QueuedRequest[] = [];
  private activeRequests = new Map<string, Promise<any>>();
  private inFlightRequests = new Set<string>();
  private rateLimitInfo = {
    isLimited: false,
    resetTime: 0,
    retryAfter: 0,
    remaining: 100,
    limit: 100
  };
  
  private circuitState = CircuitState.CLOSED;
  private failureCount = 0;
  private lastFailureTime = 0;
  private successCount = 0;
  private circuitOpenTime = 0;
  
  private readonly circuitConfig: CircuitBreakerConfig = {
    failureThreshold: 5,       
    recoveryTimeout: 30000,     
    successThreshold: 3,        
    monitoringWindow: 60000     
  };
  
  private requestStats = {
    total: 0,
    successful: 0,
    failed: 0,
    totalResponseTime: 0,
    circuitBreakerTrips: 0
  };
  
  private readonly MAX_CONCURRENT = 6;
  // Readable rather than private: a spec has to pin the number the manager actually uses, and a
  // copy in the spec is a second place to edit while a cast to a private field yields undefined
  // on a rename - which reads as "no default supplied" and silently falls back to three.
  readonly MAX_RETRIES = 3;
  private readonly BASE_DELAY = 1000;
  private readonly MAX_DELAY = 30000;
  private readonly JITTER_FACTOR = 0.1;

  
  async enqueue(url: string, config: any, options: RequestOptions = {}): Promise<any> {
    const deduplicationKey = options.deduplicationKey || `${config.method || 'GET'}:${url}`;
    
    if (this.activeRequests.has(deduplicationKey)) {
      return this.activeRequests.get(deduplicationKey);
    }

    return new Promise((resolve, reject) => {
      const request: QueuedRequest = {
        id: Math.random().toString(36).substr(2, 9),
        url,
        config,
        options: {
          priority: 'medium',
          timeout: 30000,
          ...options,
          // After the spread, so an explicit retries: 0 is not overwritten.
          retries: resolveRetries(config, options, this.MAX_RETRIES),
          explicitRetries: options.retries !== undefined,
        },
        resolve,
        reject,
        timestamp: Date.now(),
        retryCount: 0
      };


      this.insertByPriority(request);
      this.processQueue();
    });
  }


  private insertByPriority(request: QueuedRequest) {
    const priorityOrder = { high: 0, medium: 1, low: 2 };
    const requestPriority = priorityOrder[request.options.priority!];
    
    let insertIndex = this.queue.length;
    for (let i = 0; i < this.queue.length; i++) {
      const queuePriority = priorityOrder[this.queue[i].options.priority!];
      if (requestPriority < queuePriority) {
        insertIndex = i;
        break;
      }
    }
    
    this.queue.splice(insertIndex, 0, request);
  }


  private checkCircuitBreaker(): void {
    const now = Date.now();
    
    if (now - this.lastFailureTime > this.circuitConfig.monitoringWindow) {
      this.failureCount = 0;
    }
    
    if (this.circuitState === CircuitState.CLOSED && 
        this.failureCount >= this.circuitConfig.failureThreshold) {
      this.circuitState = CircuitState.OPEN;
      this.circuitOpenTime = now;
      this.requestStats.circuitBreakerTrips++;
      console.warn(`Circuit breaker OPENED after ${this.failureCount} failures`);
    }
    
    if (this.circuitState === CircuitState.OPEN && 
        now - this.circuitOpenTime > this.circuitConfig.recoveryTimeout) {
      this.circuitState = CircuitState.HALF_OPEN;
      this.successCount = 0;
      console.info('Circuit breaker HALF-OPEN - testing recovery');
    }
  }
  

  private recordRequestResult(success: boolean, answered = false): void {
    const now = Date.now();
    
    if (success) {
      if (this.circuitState === CircuitState.HALF_OPEN) {
        this.successCount++;
        if (this.successCount >= this.circuitConfig.successThreshold) {
          this.circuitState = CircuitState.CLOSED;
          this.failureCount = 0;
          console.info('Circuit breaker CLOSED - service recovered');
        }
      } else if (this.circuitState === CircuitState.CLOSED) {

        this.failureCount = Math.max(0, this.failureCount - 1);
      }
    } else if (answered) {
      // The server answered, so it is up: a 500 with a body is a route's decision, not the
      // outage a circuit breaker is for. Counting it here is how one corrupt row opened the
      // breaker on the withdrawals page - five answered failures in sixty seconds, from three
      // reads that retry - and the breaker then refused requests the server would have
      // answered. A failure with no `response` still counts, because nothing came back.
      //
      // `lastFailureTime` is deliberately left alone. It marks the last failure this breaker
      // counted, and the window is measured from it; touching it here restarted the window over
      // failures that were already counted, so four transport failures followed by an answered
      // 500 fifty seconds later left the count standing past its own window and the next
      // transport failure opened the breaker on evidence older than sixty seconds.
    } else {
      this.failureCount++;
      this.lastFailureTime = now;
      
      if (this.circuitState === CircuitState.HALF_OPEN) {
        this.circuitState = CircuitState.OPEN;
        this.circuitOpenTime = now;
        console.warn('Circuit breaker back to OPEN - recovery failed');
      }
    }
    
    this.checkCircuitBreaker();
  }
  

  private isRequestAllowed(): boolean {
    this.checkCircuitBreaker();
    
    if (this.circuitState === CircuitState.OPEN) {
      return false;
    }
    
    if (this.circuitState === CircuitState.HALF_OPEN) {
      return this.activeRequests.size < 2;
    }
    
    return true; 
  }


  private async processQueue() {
    if (this.rateLimitInfo.isLimited) {
      const now = Date.now();
      if (now < this.rateLimitInfo.resetTime) {
        setTimeout(() => this.processQueue(), this.rateLimitInfo.resetTime - now);
        return;
      } else {
        this.rateLimitInfo.isLimited = false;
      }
    }

    while (this.queue.length > 0 && this.inFlightRequests.size < this.MAX_CONCURRENT) {
      const request = this.queue.shift()!;
      this.executeRequest(request);
    }
  }

  private async executeRequest(request: QueuedRequest) {
    const { id, url, config, options, resolve, reject } = request;
    const deduplicationKey = options.deduplicationKey || `${config.method || 'GET'}:${url}`;

    if (!this.isRequestAllowed()) {
      // The request's own last answer wins over the breaker's sentence. A retry that is refused
      // before it is sent has learnt nothing new about the row, and the caller's page can only
      // act on what the server said: the withdrawals panel reads `response.data.code` to decide
      // whether a retry could ever clear the failure, and the breaker's `Error` carries no
      // `response`, so every code read as absent and a dead end rendered as a transient failure.
      const error = new Error('Circuit breaker is OPEN - service temporarily unavailable');
      (error as any).code = 'CIRCUIT_BREAKER_OPEN';
      (error as any).retryAfter = Math.ceil(this.circuitConfig.recoveryTimeout / 1000);
      reject(rejectionFor(request.lastError, error));
      return;
    }
    
    this.inFlightRequests.add(id);
    const startTime = Date.now();

    try {
    
      const { default: configuredAxiosInstance } = await import('./axiosInstance');
      
      const requestPromise = configuredAxiosInstance.direct({
        url,
        timeout: options.timeout,
        // The response interceptor reads this off the request config, so it has to
        // travel with the request and not only in the queue's options.
        ...(options.quiet ? { quiet: true } : {}),
        ...config
      });

      this.activeRequests.set(deduplicationKey, requestPromise);
      
      const response = await requestPromise;
      
      this.requestStats.total++;
      this.requestStats.successful++;
      this.requestStats.totalResponseTime += Date.now() - startTime;
      
      this.recordRequestResult(true);
      
      this.activeRequests.delete(deduplicationKey);
      this.inFlightRequests.delete(id);
      
      resolve(response);
      this.processQueue();
      
    } catch (error: any) {
      this.inFlightRequests.delete(id);
      this.activeRequests.delete(deduplicationKey);
      
      this.requestStats.total++;
      this.requestStats.failed++;
      
      // What the server said, kept on the request so a later attempt that never reaches the
      // server can still hand the caller the answer it already has.
      request.lastError = error;
      this.recordRequestResult(false, !breakerCountsFailure(error));
      
      if (error.response?.status === 429) {
        // A refusal is not a failure worth repeating: the bucket is a fixed window, so a
        // re-queued request inside it is refused again and spends another of the
        // allowance the window was holding. retry-policy.ts carries the reasoning, and
        // nothing below re-queues a 429 either - the shared rule stopped calling it
        // retryable.
        this.handleRateLimit(error.response);
      }
      
      // The retry budget: the caller's own number when it chose one, the
      // default when this failure may be repeated at all, none otherwise. A
      // POST is never repeated by default, whether it was answered with a 500
      // or lost its response (both may have landed); only a caller can opt in.
      const retryBudget = retryBudgetFor(
        request.options,
        request.config?.method,
        error,
        this.MAX_RETRIES,
      );
      if (this.isRetryableError(error, config) && request.retryCount < retryBudget) {
        request.retryCount++;
        const delay = this.calculateBackoffDelay(request.retryCount);
        setTimeout(() => {
          this.queue.unshift(request);
          this.processQueue();
        }, delay);
        return;
      }
      
      // Counted once, at the top of the catch: the second pair here made every
      // failed request look like two failures in the stats.
      reject(error);
      this.processQueue();
    }
  }


  private handleRateLimit(response: any) {
    console.warn('Rate limit hit - implementing recovery strategy');
    
    const headers = response.headers;
    this.rateLimitInfo.remaining = 0;
    

    let retryAfterMs = 60000; 
    
    if (headers['retry-after']) {
      const retryAfter = headers['retry-after'];
      if (isNaN(retryAfter)) {
        retryAfterMs = new Date(retryAfter).getTime() - Date.now();
      } else {
        retryAfterMs = parseInt(retryAfter) * 1000;
      }
    } else if (headers['ratelimit-reset'] || headers['x-ratelimit-reset']) {
      const resetHeader = headers['ratelimit-reset'] || headers['x-ratelimit-reset'];
      const resetTime = resetHeader.includes('T') 
        ? new Date(resetHeader).getTime()
        : parseInt(resetHeader) * 1000;
      retryAfterMs = Math.max(0, resetTime - Date.now());
    }
    
    retryAfterMs = Math.max(5000, Math.min(retryAfterMs, 300000)); 
    
    this.rateLimitInfo.resetTime = Date.now() + retryAfterMs;
    this.rateLimitInfo.retryAfter = retryAfterMs;
    this.rateLimitInfo.isLimited = true;
    
    this.circuitConfig.recoveryTimeout = Math.max(
      this.circuitConfig.recoveryTimeout,
      retryAfterMs
    );
    
    console.info(`Rate limit recovery scheduled in ${Math.ceil(retryAfterMs / 1000)}s`);
    
    setTimeout(() => {
      console.info('Rate limit window expired - resuming normal operation');
      this.rateLimitInfo.isLimited = false;
      this.rateLimitInfo.remaining = this.rateLimitInfo.limit || 100;
    }, retryAfterMs);
  }

  private calculateBackoffDelay(retryCount: number): number {
    const exponentialDelay = Math.min(
      this.BASE_DELAY * Math.pow(2, retryCount - 1),
      this.MAX_DELAY
    );
    
    const jitter = exponentialDelay * this.JITTER_FACTOR * Math.random();
    return exponentialDelay + jitter;
  }


  // The rule lives in one place now, so the two consoles cannot drift:
  // @packages/utils/http/retry-policy. Reads may be retried, writes never.
  private isRetryableError(error: any, config?: any): boolean {
    return isRetryableRequest(error, config);
  }



  getStatus() {
    const now = Date.now();
    const avgResponseTime = this.requestStats.successful > 0 
      ? this.requestStats.totalResponseTime / this.requestStats.successful 
      : 0;
    
    return {
      activeRequests: this.inFlightRequests.size,
      queuedRequests: this.queue.length,
      maxConcurrentRequests: this.MAX_CONCURRENT,
      
      isRateLimited: this.rateLimitInfo.isLimited,
      rateLimitResetTime: this.rateLimitInfo.resetTime,
      rateLimitResetIn: Math.max(0, this.rateLimitInfo.resetTime - now),
      
      circuitState: this.circuitState,
      circuitFailureCount: this.failureCount,
      circuitSuccessCount: this.successCount,
      circuitBreakerTrips: this.requestStats.circuitBreakerTrips,
      circuitRecoveryTimeRemaining: this.circuitState === CircuitState.OPEN 
        ? Math.max(0, (this.circuitOpenTime + this.circuitConfig.recoveryTimeout) - now)
        : 0,
      
      totalRequests: this.requestStats.total,
      successfulRequests: this.requestStats.successful,
      failedRequests: this.requestStats.failed,
      successRate: this.requestStats.total > 0 
        ? this.requestStats.successful / this.requestStats.total 
        : 1,
      averageResponseTime: Math.round(avgResponseTime),
      
      healthStatus: this.getHealthStatus()
    };
  }
  

  private getHealthStatus(): 'healthy' | 'degraded' | 'critical' | 'circuit_open' {
    if (this.circuitState === CircuitState.OPEN) {
      return 'circuit_open';
    }
    
    const successRate = this.requestStats.total > 0 
      ? this.requestStats.successful / this.requestStats.total 
      : 1;
    
    if (successRate >= 0.95 && this.inFlightRequests.size <= this.MAX_CONCURRENT * 0.7) {
      return 'healthy';
    } else if (successRate >= 0.8 && this.inFlightRequests.size <= this.MAX_CONCURRENT) {
      return 'degraded';
    } else {
      return 'critical';
    }
  }


  clear() {
    this.queue.forEach(request => {
      request.reject(new Error('Request cancelled'));
    });
    this.queue = [];
    this.activeRequests.clear();
  }
}


export const requestManager = new RequestManager();
