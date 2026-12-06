import axios, { AxiosRequestConfig, AxiosResponse } from 'axios';
import { requestManager, RequestOptions } from './requestManager';
import { refreshRecoveryMessage, refreshWasRefused } from '@packages/utils/http/refresh-outcome';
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
  baseURL: process.env.NEXT_PUBLIC_SERVER_URL,
  withCredentials: true,
  timeout: 30000, 
});

let isRefreshing = false;
// The recovery sentence is worth saying once, not once per failing request.
let refreshRecoveryShown = false;
// Row 323: each parked request keeps its own resolve AND reject, the way
// user-ui's interceptor does. A resolve alone could not settle a request whose
// refresh had already failed.
type RefreshWaiter = { resolve: () => void; reject: (reason: unknown) => void };
let refreshSubscribers: RefreshWaiter[] = [];
let rateLimitCount = 0;
let lastRateLimitTime = 0;
// A failed request that retries shows its toast on every attempt, so an outage
// stacked the same sentence twice. One per window is enough to say it happened.
let lastServerErrorToastAt = 0;
const SERVER_ERROR_TOAST_WINDOW_MS = 8000;


const handleLogout = () => {
  const currentPath = window.location.pathname;
  if (currentPath !== "/login" && !currentPath.startsWith("/public")) {
    requestManager.clear();
    window.location.href = "/login";
  }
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
// never reached their own error path. The refresh's error is passed along for
// the log; each waiter rejects with its own request's error instead.
const onRefreshFailure = (refreshError: unknown) => {
  const parked = refreshSubscribers;
  refreshSubscribers = [];
  parked.forEach((waiter) => waiter.reject(refreshError));
};


axiosInstance.interceptors.request.use(
  (config) => {
    config.metadata = { startTime: Date.now() };
    // Row 297: state-changing requests carry the double-submit token. A missing
    // cookie is left to the 403 retry below.
    const csrf = csrfHeadersFor('seller', config.method);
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

   
    if (error.response?.status === 429) {
      rateLimitCount++;
      lastRateLimitTime = currentTime;
      
      if (showToast) {
        if (rateLimitCount === 1) {
          showToast('Server is busy. Please wait a moment...', 'loading');
        } else if (rateLimitCount <= 3) {
          showToast('High traffic detected. Please wait...', 'loading');
        } else {
          showToast('System overloaded. Please wait a moment...', 'error');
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
        ...csrfHeadersFor('seller', originalRequest.method),
      };
      return axiosInstance(originalRequest);
    }

    const is401 = error.response?.status === 401;
    const isRetry = originalRequest?._retry;
    
    if (is401 && !isRetry) {
      if (error.response?.data?.message?.includes("No refresh token provided")) {
        handleLogout();
        return Promise.reject(error);
      }
      
      if (error.response?.data?.message?.includes("suspended") || 
          error.response?.data?.message?.includes("deleted")) {
        console.warn("Account suspended/deleted, logging out");
        if (showToast) {
          showToast('Your account has been suspended or deleted by an administrator.', 'error');
        }
        handleLogout();
        return Promise.reject(error);
      }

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
        await withCsrfRetry(
          (headers) =>
            axios.post(
              `${process.env.NEXT_PUBLIC_SERVER_URL}/api/refresh-token`,
              { role: "seller" },
              { withCredentials: true, headers },
            ),
          "seller",
        );
        
        isRefreshing = false;
        onRefreshSuccess();
        return axiosInstance(originalRequest);
      } catch (refreshError) {
        isRefreshing = false;
        // Release everyone parked behind this refresh before anything else, or
        // they wait for a refresh that will never come.
        onRefreshFailure(refreshError);
        // Only a refusal (400/401) ends the session; a 500, timeout or lost
        // connection keeps it and surfaces the failure (row 285).
        if (refreshWasRefused(refreshError)) {
          handleLogout();
        } else {
          // Not a refusal, so the session stays. If the CSRF guard is what
          // refused the refresh, say so with the one action that helps, rather
          // than leaving every request to 401 in silence (row 285).
          const recovery = refreshRecoveryMessage(refreshError);
          if (recovery && showToast && !refreshRecoveryShown) {
            refreshRecoveryShown = true;
            showToast(recovery, 'error');
          }
        }
        // Row 323: reject with the ORIGINAL 401, not the refresh call's failure.
        // The refresh answers 400 when there is no refresh cookie and 403 when it
        // is refused, so a caller that switches on the status saw a number that
        // says nothing about the request it made - and the same signed-out
        // person got a different status in the storefront than in this console.
        // The refresh failure is still logged above.
        console.warn('Token refresh failed:', (refreshError as any)?.message);
        return Promise.reject(error);
      }
    }

    if (error.response?.status >= 500 && showToast) {
      if (currentTime - lastServerErrorToastAt > SERVER_ERROR_TOAST_WINDOW_MS) {
        lastServerErrorToastAt = currentTime;
        showToast('The server had a problem with that request. Try again in a moment.', 'error');
      }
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
