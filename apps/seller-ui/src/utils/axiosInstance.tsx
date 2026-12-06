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
let refreshSubscribers: (() => void)[] = [];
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


const subscribeTokenRefresh = (callback: () => void) => {
  refreshSubscribers.push(callback);
};

const onRefreshSuccess = () => {
  refreshSubscribers.forEach((callback) => callback());
  refreshSubscribers = [];
  // A refresh that worked clears the notice for the next time it is needed.
  refreshRecoveryShown = false;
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
        return new Promise((resolve) => {
          subscribeTokenRefresh(() => resolve(axiosInstance(originalRequest)));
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
        refreshSubscribers = [];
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
        return Promise.reject(refreshError);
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
