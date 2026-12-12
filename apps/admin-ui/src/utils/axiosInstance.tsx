import axios, { AxiosRequestConfig, AxiosResponse } from 'axios';
import { requestManager, RequestOptions } from './requestManager';
import { refreshRecoveryMessage, refreshWasRefused } from '@packages/utils/http/refresh-outcome';
import { canRetryMethod } from '@packages/utils/http/retry-policy';
import { routeSentenceOf } from '@packages/error-handler/generic-messages';
import { CSRF_HEADER, csrfHeadersFor, isCsrfFailure, withCsrfRetry } from '@packages/libs/auth/csrf-client';

declare module 'axios' {
  interface InternalAxiosRequestConfig {
    metadata?: {
      startTime: number;
    };
  }
}


let showToast: ((message: string, type: 'success' | 'error' | 'loading') => void) | null = null;


export const setToastFunction = (toastFn: typeof showToast) => {
  showToast = toastFn;
};

const axiosInstance = axios.create({
  baseURL: process.env.NEXT_PUBLIC_SERVER_URI,
  withCredentials: true,
  timeout: 30000, 
});

let isRefreshing = false;
// The recovery sentence is worth saying once, not once per failing request.
let refreshRecoveryShown = false;
// Row 323: each parked request keeps its own resolve AND reject, the way
// user-ui's interceptor does. A resolve alone could not settle a request whose
// refresh had already failed.
type RefreshWaiter = {
  resolve: () => void;
  // Rejected with the reason the interceptor chose: the request's own 401 when
  // the refresh was refused, the refresh's failure when it was not.
  reject: (reason: unknown) => void;
};
let refreshSubscribers: RefreshWaiter[] = [];
let rateLimitCount = 0;
let lastRateLimitTime = 0;
let isLoggingOut = false;


const handleLogout = () => {
  // Row 303: latch only when this actually ends the session in this page
  // lifetime. The assignment below is a document load, which resets module
  // state on its own. Setting the flag without navigating is what left the
  // console unable to refresh: on "/" the login page is already there, so
  // nothing reloaded, the flag survived the next sign-in, and every 401 after
  // it was rejected without a refresh ever being attempted.
  if (window.location.pathname === "/") {
    return;
  }
  isLoggingOut = true;
  requestManager.clear();
  window.location.href = "/";
};

export const setLoggingOut = (value: boolean) => {
  isLoggingOut = value;
};


const subscribeTokenRefresh = (waiter: RefreshWaiter) => {
  refreshSubscribers.push(waiter);
};

const onRefreshSuccess = () => {
  const parked = refreshSubscribers;
  refreshSubscribers = [];
  parked.forEach((waiter) => waiter.resolve());
  // A refresh that worked clears the notice for the next time it is needed.
  refreshRecoveryShown = false;
};

// Row 323: every request that joined the wait gets its own rejection. Clearing
// the list without settling them left those requests on a spinner forever - the
// lead request's error was correct and did not help, because the parked ones
// never reached their own error path. Each waiter rejects with its own
// request's error, so it lands in its own catch with its own status.
const onRefreshFailure = (reason: unknown) => {
  const parked = refreshSubscribers;
  refreshSubscribers = [];
  parked.forEach((waiter) => waiter.reject(reason));
};


axiosInstance.interceptors.request.use(
  (config) => {
    config.metadata = { startTime: Date.now() };
    // Row 297: state-changing requests carry the double-submit token. A missing
    // cookie is left to the 403 retry below.
    const csrf = csrfHeadersFor('admin', config.method);
    if (csrf[CSRF_HEADER]) {
      config.headers = { ...((config.headers as any) || {}), ...csrf };
    }
    return config;
  },
  (error) => Promise.reject(error)
);


axiosInstance.interceptors.response.use(
  (response: AxiosResponse) => {
    const endTime = Date.now();
    const startTime = response.config.metadata?.startTime || endTime;
    const responseTime = endTime - startTime;
    
    if (responseTime > 5000) {
      console.warn(`Slow request detected: ${response.config.url} took ${responseTime}ms`);
    }
    
    return response;
  },
  async (error) => {
    const originalRequest = error.config;
    const currentTime = Date.now();

    // A quiet request is a background refresh the person on this screen did not
    // make. It says nothing: the page that asked for it draws its own box.
    const quiet = Boolean((originalRequest as any)?.quiet);

    if (error.response?.status === 429) {
      rateLimitCount++;
      lastRateLimitTime = currentTime;
      
      if (showToast && !quiet) {
        if (rateLimitCount === 1) {
          showToast('Dashboard busy. Please wait a moment...', 'loading');
        } else if (rateLimitCount <= 3) {
          showToast('High traffic detected. Please wait...', 'loading');
        } else {
          showToast('System overloaded. Using smart delays...', 'error');
        }
      }
      
      return Promise.reject(error);
    }
    
    if (currentTime - lastRateLimitTime > 300000) {
      rateLimitCount = 0;
    }

    // Row 297: a CSRF refusal is recoverable, never a sign-out. The 403 sets a
    // fresh token cookie for a live session; retry exactly once.
    if (isCsrfFailure(error) && originalRequest && !originalRequest._csrfRetry) {
      originalRequest._csrfRetry = true;
      originalRequest.headers = {
        ...(originalRequest.headers || {}),
        ...csrfHeadersFor('admin', originalRequest.method),
      };
      return axiosInstance(originalRequest);
    }

    if (error.response?.status === 401 && !originalRequest._retry && !isLoggingOut) {
      if (isRefreshing) {
        return new Promise<void>((resolve, reject) => {
          subscribeTokenRefresh({
            resolve: () => resolve(axiosInstance(originalRequest)),
            // Its own reject, so this request settles the way it would have on
            // its own rather than waiting for a refresh that already failed.
            reject,
          });
        });
      }
      
      originalRequest._retry = true;
      isRefreshing = true;
      
      try {
        await withCsrfRetry(
          (headers) =>
            axios.post(
              `${process.env.NEXT_PUBLIC_SERVER_URI}/api/refresh-token`,
              { role: "admin" },
              { withCredentials: true, headers },
            ),
          "admin",
        );
        
        isRefreshing = false;
        onRefreshSuccess();
        return axiosInstance(originalRequest);
      } catch (refreshError: any) {
        // A 400/401 here just means there is no session to refresh (a
        // logged-out visitor) - expected, not an error. In dev, console.error
        // opens the Next.js overlay over the page, so keep it to real failures.
        const refreshStatus = refreshError?.response?.status;
        if (refreshStatus !== 400 && refreshStatus !== 401) {
          console.error('Token refresh failed:', refreshError.message);
        }
        isRefreshing = false;
        // Row 323: a refusal ends the session, so the lead request and everything
        // parked behind it fail as a 401 - the status a page signs someone out
        // on. Every parked request is itself a 401, so the lead's error carries
        // the status its own error would have.
        if (refreshWasRefused(refreshError)) {
          onRefreshFailure(error);
          handleLogout();
          return Promise.reject(error);
        }
        // Row 285: the refresh did not answer the question - a 500, a timeout, a
        // lost connection - or the CSRF guard refused the call. The session
        // stays, so nothing here may look like an authentication failure: the
        // dashboard guard sends a 400/401 straight to /login, so rejecting with
        // the request's own 401 would bounce a signed-in admin to the login
        // screen mid-task over a blip. The request fails with the refresh's
        // failure instead, which the page reports as a failure, and the parked
        // ones fail the same way.
        onRefreshFailure(refreshError);
        const recovery = refreshRecoveryMessage(refreshError);
        if (recovery && showToast && !refreshRecoveryShown) {
          refreshRecoveryShown = true;
          showToast(recovery, 'error');
        }
        return Promise.reject(refreshError);
      }
    }
    
    // If we're logging out, just reject the request without refresh attempts
    if (error.response?.status === 401 && isLoggingOut) {
      return Promise.reject(error);
    }


    if (error.response?.status >= 500 && showToast && !quiet) {
      // The route's own sentence wins; the error handler's catch-alls ("Internal Server Error")
      // are not one and fall through to this line. The line is advice about a read: on a write a
      // 500 says the server failed, not that the write did not land, so a write is told nothing
      // was confirmed and to check before sending it again, as canRetryMethod decides everywhere
      // else in this console. The line names no way to check, the same as the buyer's: this
      // interceptor sees every write the console makes and cannot tell which one failed, and an
      // admin is often mid-form on a slider, a category or a user record, so a reload would both
      // discard unsaved work and, on a write the console still applied locally, mislead.
      showToast(
        routeSentenceOf(error) ??
          (canRetryMethod(originalRequest)
            ? 'The server had a problem with that request. Try again in a moment.'
            : 'The server had a problem with that request. Nothing was confirmed, so check before sending it again.'),
        'error',
      );
    }

    return Promise.reject(error);
  }
);


const enhancedAxiosInstance = {
  ...axiosInstance,
  
  async get(url: string, config?: AxiosRequestConfig & { requestOptions?: RequestOptions }) {
    const { requestOptions, ...axiosConfig } = config || {};
    return requestManager.enqueue(url, { method: 'GET', ...axiosConfig }, requestOptions);
  },
  
  async post(url: string, data?: any, config?: AxiosRequestConfig & { requestOptions?: RequestOptions }) {
    const { requestOptions, ...axiosConfig } = config || {};
    return requestManager.enqueue(url, { method: 'POST', data, ...axiosConfig }, requestOptions);
  },
  
  async put(url: string, data?: any, config?: AxiosRequestConfig & { requestOptions?: RequestOptions }) {
    const { requestOptions, ...axiosConfig } = config || {};
    return requestManager.enqueue(url, { method: 'PUT', data, ...axiosConfig }, requestOptions);
  },
  
  async patch(url: string, data?: any, config?: AxiosRequestConfig & { requestOptions?: RequestOptions }) {
    const { requestOptions, ...axiosConfig } = config || {};
    return requestManager.enqueue(url, { method: 'PATCH', data, ...axiosConfig }, requestOptions);
  },
  
  async delete(url: string, config?: AxiosRequestConfig & { requestOptions?: RequestOptions }) {
    const { requestOptions, ...axiosConfig } = config || {};
    return requestManager.enqueue(url, { method: 'DELETE', ...axiosConfig }, requestOptions);
  },
  
  direct: axiosInstance,
  
  getStatus: () => requestManager.getStatus(),
};
export default enhancedAxiosInstance;
