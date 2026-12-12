import axios from "axios";
import { runRedirectToLogin } from "./redirect";
import { toast as hotToast } from "react-hot-toast";
import { canRetryMethod } from "@packages/utils/http/retry-policy";
import { routeSentenceOf } from "@packages/error-handler/generic-messages";
import { refreshRecoveryMessage, refreshWasRefused } from "@packages/utils/http/refresh-outcome";
import { CSRF_HEADER, csrfHeadersFor, isCsrfFailure, withCsrfRetry } from "@packages/libs/auth/csrf-client";
import { useStore } from "../store";

// Pages fetch on the server too, where the toast library is not usable and threw, so the page returned 500.
// Only show toasts in the browser.
const toast = {
  loading: (...args: Parameters<typeof hotToast.loading>) => {
    if (typeof window !== "undefined") hotToast.loading(...args);
  },
  error: (...args: Parameters<typeof hotToast.error>) => {
    if (typeof window !== "undefined") hotToast.error(...args);
  },
};

const rateLimitState = {
  isRateLimited: false,
  backoffUntil: 0,
  consecutiveErrors: 0,
  lastErrorTime: 0,
};

const requestQueue: Array<{
  config: any;
  resolve: (value: any) => void;
  reject: (error: any) => void;
}> = [];

let activeRequests = 0;
const MAX_CONCURRENT_REQUESTS = 6;
let processingQueue = false;

const calculateBackoffDelay = (consecutiveErrors: number): number => {
  const baseDelay = 1000;
  const maxDelay = 30000;
  const jitter = Math.random() * 0.3;
  return Math.min(
    baseDelay * Math.pow(2, consecutiveErrors) * (1 + jitter),
    maxDelay,
  );
};

const processQueue = async (): Promise<void> => {
  if (processingQueue || requestQueue.length === 0) return;
  if (activeRequests >= MAX_CONCURRENT_REQUESTS) return;
  if (rateLimitState.isRateLimited && Date.now() < rateLimitState.backoffUntil)
    return;

  processingQueue = true;
  const { config, resolve, reject } = requestQueue.shift()!;
  activeRequests++;

  try {
    const response = await axios(config);
    rateLimitState.consecutiveErrors = 0;
    rateLimitState.isRateLimited = false;
    resolve(response);
  } catch (error: any) {
    if (error.response?.status === 429) {
      handle429Error(error, config, resolve, reject);
    } else {
      rateLimitState.consecutiveErrors++;
      rateLimitState.lastErrorTime = Date.now();
      reject(error);
    }
  } finally {
    activeRequests--;
    processingQueue = false;
    setTimeout(processQueue, 50);
  }
};

const handle429Error = (
  error: any,
  config: any,
  resolve: any,
  reject: any,
): void => {
  const retryAfter = error.response?.headers["retry-after"];
  const backoffDelay = retryAfter
    ? parseInt(retryAfter) * 1000
    : calculateBackoffDelay(rateLimitState.consecutiveErrors);

  rateLimitState.isRateLimited = true;
  rateLimitState.backoffUntil = Date.now() + backoffDelay;
  rateLimitState.consecutiveErrors++;

  if (rateLimitState.consecutiveErrors === 1) {
    toast.loading("High traffic detected. Optimizing your experience...", {
      id: "rate-limit-toast",
      duration: Math.min(backoffDelay, 5000),
    });
  }

  setTimeout(() => {
    requestQueue.unshift({ config, resolve, reject });
    processQueue();
  }, backoffDelay);
};

const makeSmartRequest = (config: any): Promise<any> => {
  return new Promise((resolve, reject) => {
    const isCritical =
      config.url?.includes("/auth/") ||
      config.url?.includes("/user/") ||
      config.priority === "critical";

    if (isCritical || activeRequests < MAX_CONCURRENT_REQUESTS) {
      activeRequests++;
      axios(config)
        .then((response) => {
          rateLimitState.consecutiveErrors = 0;
          resolve(response);
        })
        .catch((error) => {
          if (error.response?.status === 429) {
            handle429Error(error, config, resolve, reject);
          } else {
            rateLimitState.consecutiveErrors++;
            reject(error);
          }
        })
        .finally(() => {
          activeRequests--;
        });
    } else {
      requestQueue.push({ config, resolve, reject });
      processQueue();
    }
  });
};

// The server's origin, under either name it is set by. This app has always read
// NEXT_PUBLIC_SERVER_URL and admin-ui reads NEXT_PUBLIC_SERVER_URI, so a user-ui
// build that set only the other spelling got baseURL undefined: every request
// through this instance stayed relative, the product page threw ERR_INVALID_URL
// and nothing on it rendered. It cost a reviewer two builds chasing a
// product-page defect that was not there, which is the same shape as a wrong
// instrument read as a wrong product. Both names are accepted here, this app's
// first, and the second because .env.example and the e2e workflow set one or the
// other depending on the app.
//
// This file and its refresh call, not the whole app. The pages that build a URL
// from the raw name themselves - login, signup, forgot-password, the homepage
// slider, analytics, the socket's refresh - still read NEXT_PUBLIC_SERVER_URL
// only, so a build that sets only the other spelling leaves those on
// "undefined/api/...". Covering them is its own cut, with a build behind it.
const SERVER_BASE_URL =
  process.env.NEXT_PUBLIC_SERVER_URL || process.env.NEXT_PUBLIC_SERVER_URI;

const axiosInstance = axios.create({
  baseURL: SERVER_BASE_URL,
  withCredentials: true,
});

let isRefreshing = false;
// Each parked request keeps its own resolve AND reject. Keeping only a resolve
// meant that when the refresh failed these promises were never settled: the
// buyer sat on a spinner forever, and the lead request's correct rejection did
// not help because the parked ones never reached their own error path.
type RefreshWaiter = { resolve: () => void; reject: () => void };
let refreshSubscribers: RefreshWaiter[] = [];

const handleLogout = () => {
  const { clearSessionData } = useStore.getState();
  clearSessionData();

  const publicPaths = ["/login", "/signup", "/forgot-password"];
  const currentPath = window.location.pathname;
  if (!publicPaths.includes(currentPath)) {
    runRedirectToLogin();
  }
};

const subscribeTokenRefresh = (waiter: RefreshWaiter) => {
  refreshSubscribers.push(waiter);
};

const onRefreshSuccess = () => {
  const parked = refreshSubscribers;
  refreshSubscribers = [];
  parked.forEach((waiter) => waiter.resolve());
};

// Every request that joined the wait gets its own rejection, so it lands in its
// own catch with its own 401 instead of hanging. Each waiter rejects with its
// own request's error, not the refresh's: the request's own error is what the
// page maps.
const onRefreshFailure = () => {
  const parked = refreshSubscribers;
  refreshSubscribers = [];
  parked.forEach((waiter) => waiter.reject());
};

const protectedRoutes = [
  "/cart",
  "/wishlist",
  "/profile",
  "/account",
  "/checkout",
];

const isProtectedRoute = () => {
  const path = window.location.pathname;
  return protectedRoutes.some((route) => path.startsWith(route));
};

// The gateway now bounds a stalled request at 30 seconds. Without this, those
// 30 seconds are a frozen screen: nothing on it says the request is still alive.
// At nine seconds a single toast says so, and it is dismissed the moment the
// request settles either way.
const STILL_WORKING_MS = 9_000;
const stillWorkingToast = (config: any) => {
  if (typeof window === "undefined") return;
  // Clear before arming: a replaced timer would otherwise fire a toast for a
  // request that has already settled.
  if (config.__stillWorkingTimer) clearTimeout(config.__stillWorkingTimer);
  config.__stillWorkingTimer = setTimeout(() => {
    toast.loading("Still working on that…", {
      id: "still-working-toast",
      duration: 30_000,
    });
  }, STILL_WORKING_MS);
};
const clearStillWorkingToast = (config: any) => {
  if (config?.__stillWorkingTimer) {
    clearTimeout(config.__stillWorkingTimer);
    config.__stillWorkingTimer = undefined;
    hotToast.dismiss("still-working-toast");
  }
};

axiosInstance.interceptors.request.use(
  (config: any) => {
    config.metadata = {
      startTime: Date.now(),
      retryCount: config.metadata?.retryCount || 0,
    };
    // Row 297: every state-changing request through this instance carries the
    // double-submit token. Reads do not need it, and a missing cookie leaves the
    // request alone - the 403 retry below is what recovers that case.
    const csrf = csrfHeadersFor("user", config.method);
    if (csrf[CSRF_HEADER]) {
      config.headers = { ...(config.headers || {}), ...csrf };
    }
    // A background request the buyer did not start does not get a "Still
    // working on that…" toast either: nothing on screen is waiting for it.
    if (!config.quiet) stillWorkingToast(config);
    return config;
  },
  (error) => {
    return Promise.reject(error);
  },
);

axiosInstance.interceptors.response.use(
  (response) => {
    const config = response.config as any;
    clearStillWorkingToast(config);
    if (config.metadata) {
      if (rateLimitState.consecutiveErrors > 0) {
        rateLimitState.consecutiveErrors = Math.max(
          0,
          rateLimitState.consecutiveErrors - 1,
        );
      }
    }
    return response;
  },
  async (error) => {
    const originalRequest = error.config;
    const status = error?.response?.status;
    clearStillWorkingToast(originalRequest);

    // A 504 from the gateway means the service did not answer in time. On a POST
    // the work may still be completing and only the answer was lost, so the
    // gateway's own sentence is what the buyer reads, and nothing here retries:
    // a second attempt could place a second order. The order settles through the
    // webhook, and the buyer is told to check rather than to pay again.
    if (
      !originalRequest?.quiet &&
      status === 504 &&
      error?.response?.data?.code === "upstream_timeout"
    ) {
      const gatewayMessage = error.response.data.message;
      toast.error(
        typeof gatewayMessage === "string" && gatewayMessage
          ? gatewayMessage
          : "The server took too long to answer. Try again in a moment.",
        { id: "gateway-timeout-toast", duration: 8_000 },
      );
      // One timeout, one toast: a page that also toasts the server's message in
      // its catch would stack a second copy of the same sentence.
      (error as any).__timeoutToastShown = true;
      return Promise.reject(error);
    }

    if (status === 429) {
      const retryAfter = error.response?.headers["retry-after"];
      const backoffDelay = retryAfter
        ? parseInt(retryAfter) * 1000
        : calculateBackoffDelay(rateLimitState.consecutiveErrors);

      rateLimitState.isRateLimited = true;
      rateLimitState.backoffUntil = Date.now() + backoffDelay;
      rateLimitState.consecutiveErrors++;

      // A 429 is a rejection, not a lost answer, so a read may be sent again.
      // A write is not retried here at all: the shared rule in
      // @packages/utils/http/retry-policy is that only reads may be repeated,
      // and a buyer's write gets confirmed rather than quietly re-sent. The
      // toasts below say what will actually happen, so a write is never told it
      // is "retrying automatically" when nothing will retry it.
      // A caller that owns its own retries says so: the settle poll counts refusals
      // and honours the wait the server named, so a second send behind one of its
      // looks would spend another refusal against the buyer's allowance while the
      // page counted one.
      const mayRetry = canRetryMethod(originalRequest) && !originalRequest?.noRateLimitRetry;

      // None of these say anything for a quiet request: a background check the
      // buyer did not make gets no "this was not sent" and no "retrying
      // automatically", because neither is theirs to read.
      if (!originalRequest?.quiet) {
        if (!mayRetry) {
          toast.error("The server is busy, so this was not sent. Try again in a moment.", {
            id: "rate-limit-toast",
            duration: 8000,
          });
        } else if (rateLimitState.consecutiveErrors === 1) {
          toast.loading("Optimizing your experience...", {
            id: "rate-limit-toast",
            duration: 3000,
          });
        } else if (rateLimitState.consecutiveErrors === 3) {
          toast.loading("High traffic detected. Please wait a moment...", {
            id: "rate-limit-toast",
            duration: 5000,
          });
        } else if (rateLimitState.consecutiveErrors >= 5) {
          toast.error("Server is busy. Retrying automatically...", {
            id: "rate-limit-toast",
            duration: 8000,
          });
        }
      }

      if (
        mayRetry &&
        !originalRequest._rateLimitRetry &&
        (originalRequest.metadata?.retryCount || 0) < 3
      ) {
        originalRequest._rateLimitRetry = true;
        originalRequest.metadata = {
          ...originalRequest.metadata,
          retryCount: (originalRequest.metadata?.retryCount || 0) + 1,
        };

        return new Promise((resolve, reject) => {
          setTimeout(() => {
            axiosInstance(originalRequest).then(resolve).catch(reject);
          }, backoffDelay);
        });
      }
    }

    // Row 297: a CSRF refusal is recoverable and is never a sign-out. The 403
    // carries a fresh token cookie for any session that is still valid; re-read
    // it and retry exactly once. A second refusal falls through to the caller.
    if (isCsrfFailure(error) && originalRequest && !originalRequest._csrfRetry) {
      originalRequest._csrfRetry = true;
      originalRequest.headers = {
        ...(originalRequest.headers || {}),
        ...csrfHeadersFor("user", originalRequest.method),
      };
      return axiosInstance(originalRequest);
    }

    const is401 = status === 401;
    const isRetry = originalRequest?._retry;

    if (is401 && !isRetry) {
      if (isRefreshing) {
        return new Promise<void>((resolve, reject) => {
          subscribeTokenRefresh({
            resolve: () => resolve(axiosInstance(originalRequest)),
            // Its own 401, so this request fails the way it would have on its
            // own rather than waiting for a refresh that already failed.
            reject: () => reject(error),
          });
        });
      }
      originalRequest._retry = true;
      isRefreshing = true;

      try {
        // Row 297: the refresh carries the CSRF token too, and retries once when
        // the browser had none (a cold tab gets one back on the 403).
        // The same origin the instance resolves against. Reading the env name
        // here instead put this one call on "undefined/api/refresh-token" in a
        // build that set only the other spelling, so a signed-in buyer whose
        // access token expired could not refresh even once baseURL was fixed.
        await withCsrfRetry(
          (headers) =>
            axios.post(
              `${SERVER_BASE_URL}/api/refresh-token`,
              { role: "user" },
              { withCredentials: true, headers },
            ),
          "user",
        );
        isRefreshing = false;
        onRefreshSuccess();
        return axiosInstance(originalRequest);
      } catch (refreshError) {
        isRefreshing = false;
        // Release everyone parked behind this refresh before anything else, or
        // they wait for a refresh that will never come.
        onRefreshFailure();
        // Only a refusal ends the session. A 500, a timeout or a lost connection
        // did not answer the question, so the buyer stays signed in and the
        // request fails on its own (row 285).
        if (refreshWasRefused(refreshError) && isProtectedRoute()) {
          handleLogout();
        } else {
          // Not a refusal, so the session stays. If the CSRF guard is what
          // refused the refresh, say so with the one action that helps, rather
          // than leaving every request to 401 in silence (row 285).
          const recovery = refreshRecoveryMessage(refreshError);
          if (recovery) toast.error(recovery, { id: "refresh-recovery", duration: 10000 });
        }
        // Reject with the ORIGINAL 401, not the refresh call's failure. The
        // refresh answers 400 when there is no refresh cookie, so a caller that
        // switches on the status saw a 400 and could not tell a signed-out buyer
        // from a broken request: the order page showed "we could not load this
        // order" with a retry that loops, instead of "sign in to see this order".
        // The original error is truthful for every caller, and the refresh
        // failure is still visible in the log below.
        console.warn("Token refresh failed:", (refreshError as any)?.message);
        return Promise.reject(error);
      }
    }

    // A quiet request is a background check the buyer did not make: it says
    // nothing on failure, here or above, and the caller owns what is shown.
    if (status >= 500) {
      // Nothing retries this request: the caller decides, and on the order page
      // that is the Try again button. The words used to promise a retry that
      // never happened.
      if (!originalRequest?.quiet) {
        // What the route wrote for the buyer wins, so a real sentence is not replaced by a
        // line that says nothing. The error handler's own catch-alls ("Internal Server
        // Error") are not that, and fall through to this app's line. That line is advice about
        // a read: on a write a 500 says the server failed, not that the write did not land, so
        // a write is told nothing was confirmed and to check before sending it again - the
        // same rule canRetryMethod applies to the retries above. The line names no way to
        // check on purpose: this interceptor sees every write the app makes and cannot tell
        // which one failed, so any pointer it gave would be false for some of them. A reload
        // would be one: add-to-cart that fails on a 5xx still writes the line into the cart,
        // so a buyer who reloaded would see the item and conclude it had saved.
        toast.error(
          routeSentenceOf(error) ??
            (canRetryMethod(originalRequest)
              ? "The server had a problem with that request. Try again in a moment."
              : "The server had a problem with that request. Nothing was confirmed, so check before sending it again."),
          {
            id: "server-maintenance-toast",
            duration: 4000,
          },
        );
      }
    } else if (
      status >= 400 &&
      status < 500 &&
      status !== 401 &&
      status !== 429
    ) {
      console.warn("Client error:", status, error.response?.data);
    }

    return Promise.reject(error);
  },
);

const enhancedAxiosInstance = Object.assign(axiosInstance, {
  smart: makeSmartRequest,
  getStatus: () => ({
    activeRequests,
    queuedRequests: requestQueue.length,
    isRateLimited: rateLimitState.isRateLimited,
    consecutiveErrors: rateLimitState.consecutiveErrors,
    backoffUntil: rateLimitState.backoffUntil,
  }),
  priority: (config: any, priority = "medium") => {
    return makeSmartRequest({ ...config, priority });
  },
});

export default enhancedAxiosInstance;
