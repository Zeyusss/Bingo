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
  baseURL: process.env.NEXT_PUBLIC_SERVER_URI,
  withCredentials: true,
  timeout: 30000, 
});

let isRefreshing = false;
// The recovery sentence is worth saying once, not once per failing request.
let refreshRecoveryShown = false;
let refreshSubscribers: (() => void)[] = [];
let rateLimitCount = 0;
let lastRateLimitTime = 0;
let isLoggingOut = false;


const handleLogout = () => {
  isLoggingOut = true;
  if (window.location.pathname !== "/") {
    requestManager.clear();
    window.location.href = "/";
  }
};

export const setLoggingOut = (value: boolean) => {
  isLoggingOut = value;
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
    
    // If we're logging out, just reject the request without refresh attempts
    if (error.response?.status === 401 && isLoggingOut) {
      return Promise.reject(error);
    }


    if (error.response?.status >= 500 && showToast && !quiet) {
      showToast('The server had a problem with that request. Try again in a moment.', 'error');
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
