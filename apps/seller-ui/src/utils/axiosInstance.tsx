import axios, { AxiosRequestConfig, AxiosResponse } from 'axios';
import { requestManager, RequestOptions } from './requestManager';
import { refreshRecoveryMessage, refreshWasRefused } from '@packages/utils/http/refresh-outcome';
import { clearSessionRecoveryNotice, setSessionRecoveryNotice } from './session-recovery';
import { CSRF_HEADER, csrfHeadersFor, isCsrfFailure, withCsrfRetry } from '@packages/libs/auth/csrf-client';
import { claimReauthReplay, markReauthDeclined, reauthReasonOf, reauthScopeOf, requestReauth } from './reauth-prompt';
import { markToastShown } from './error-toast';
import { isGenericServerMessage } from '@packages/error-handler/generic-messages';
import { canRetryMethod } from '@packages/utils/http/retry-policy';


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
// A refresh that has just happened answers every 401 raised before it finished. The replay carries
// the new session, and if the replay is refused as well the session is the problem, not the token -
// so a second POST within this window is the same question asked again. Measured: a page that lost
// its session posted sixteen times across five loads, and one load posted ten.
let lastRefreshFinishedAt = 0;
const REFRESH_QUIET_MS = 5000;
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
  // A refresh that worked is the end of the condition the notice described.
  clearSessionRecoveryNotice();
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
    const csrf = csrfHeadersFor('seller', config.method);
    if (csrf[CSRF_HEADER]) {
      config.headers = { ...((config.headers as any) || {}), ...csrf };
    }
    return config;
  },
  (error) => Promise.reject(error)
);


// The sentence a 429 body carries when the route wrote one. A missing, blank or
// non-string message is not a sentence, and the caller's generic line stands in
// for it rather than an empty toast.
const refusalMessageOf = (error: any): string | null => {
  const message = error?.response?.data?.message;
  if (typeof message !== 'string') return null;
  const trimmed = message.trim();
  return trimmed ? trimmed : null;
};

// The same, for a 5xx. The error-handler package's own catch-all sentences ("Internal
// Server Error", "Database error" and the other two) are not something a route wrote for
// the seller: they are true and they are log-speak, and they drop the retry advice the
// client's own line carries, so they count as no sentence and that line stands. The package
// owns the list; nothing here spells one of them. Not applied to a 429: a rate-limit
// refusal's own sentence is what happened, and the busy-server lines would invent a cause.
const serverSentenceOf = (error: any): string | null => {
  const sentence = refusalMessageOf(error);
  return sentence !== null && isGenericServerMessage(sentence) ? null : sentence;
};

axiosInstance.interceptors.response.use(
  (response: AxiosResponse) => {
    const endTime = Date.now();
    const startTime = response.config.metadata?.startTime || endTime;
    const responseTime = endTime - startTime;
    
    if (responseTime > 5000) {
      console.warn(`Slow request detected: ${response.config.url} took ${responseTime}ms`);
    }
    // A successful replay of a retried request is the one answer that proves the refreshed
    // session works, and it ends the burst the quiet window was damping. Guarded on the mark
    // rather than cleared on any 2xx: a page load interleaves public and protected requests, and
    // an unguarded clear let each public success re-arm the window so the next 401 asked again -
    // one 2xx among seven 401s bought two POSTs, three bought four. A session that recovers
    // without any retried request succeeding keeps the window for its five seconds, which is the
    // old behaviour and what the window is for.
    if ((response.config as any)?._retry) {
      lastRefreshFinishedAt = 0;
    }
    
    return response;
  },
  async (error) => {
    const originalRequest = error.config;
    const currentTime = Date.now();

    // A quiet request is one whose page has something more specific to say than this
    // interceptor can - on a 5xx, that is the page's own line naming the object that
    // failed, and the shared sentence below is the vaguer account of the same answer.
    //
    // Only the 5xx branch reads it. The 429 branch keeps its own lines on purpose: a
    // sentence-less 429 says "Server is busy. Please wait a moment...", which names the
    // remedy, and a page's "Could not delete the product" names the object but tells the
    // seller nothing to do about it. Neither line is wrong and the pair is worse than
    // either, so the remedy wins on a rate limit and the page's line wins on a 5xx.
    const quiet = Boolean((originalRequest as any)?.quiet);

    if (error.response?.status === 429) {
      rateLimitCount++;
      lastRateLimitTime = currentTime;

      // Row 1850: a route that answered 429 with a sentence gets that sentence
      // on the toast, alone. The withdrawal limiter's says what the limit is and
      // when it lifts ("You have tried to withdraw ten times this hour. Wait an
      // hour before trying again."), and the generic line under it said the
      // server was busy, which is not what happened: the server answered, and it
      // answered with the reason. The three lines below are for a 429 whose body
      // carries no sentence to show.
      const refusal = refusalMessageOf(error);
      // A quiet request is one whose page states this refusal itself, in its own words and in a
      // place that stays: the withdrawals screen renders the reason and the countdown above the
      // button. Three reads failing on one load used to stack three toasts over that panel, each
      // saying what it already said. The 5xx branch has read `quiet` since it was added; this one
      // did not, and a rate limit is exactly the failure a page is most likely to render itself.
      // Nothing is marked as toasted on this path either: the marker tells a page "the answer has
      // already been shown", and here it has not.
      if (showToast && !quiet) {
        // The marker the pages read: whatever this branch shows, the answer has been toasted, so a
        // caller that catches the same error must not show it again.
        markToastShown(error);
        if (refusal) {
          showToast(refusal, 'error');
        } else if (rateLimitCount === 1) {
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

    // A money route refused for want of a recent password: ask once, then replay the
    // request once. claimReauthReplay marks the request before the prompt opens, so a
    // second 403 on the replay - a different rule, or a marker that did not stick - is a
    // real refusal that reaches the caller instead of prompting again.
    if (claimReauthReplay(error, originalRequest)) {
      const confirmed = await requestReauth(reauthReasonOf(error), reauthScopeOf(error));
      if (confirmed) return axiosInstance(originalRequest);
      // Declined: the refusal has been answered by the seller's own cancel, so the caller
      // must not report it as an error beside the prompt that just closed.
      markReauthDeclined(error);
      return Promise.reject(error);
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
          // Marked like every other answer this interceptor speaks for: the only reason a page
          // does not add its own sentence here is that the logout unmounts it first, and a
          // branch that relies on being unmounted is one refactor from speaking twice.
          markToastShown(error);
          showToast('Your account has been suspended or deleted by an administrator.', 'error');
        }
        handleLogout();
        return Promise.reject(error);
      }

      // Just refreshed: this 401 was raised before that answer arrived, or it is the replay of one
      // that was. Asking again inside the window is what turned one page load into ten POSTs.
      // Below the two sign-out branches on purpose: a suspended or deleted account, or a missing
      // refresh cookie, still has to sign the seller out on the first answer, and a window that
      // sat above them would keep a dead session alive for five seconds.
      if (Date.now() - lastRefreshFinishedAt < REFRESH_QUIET_MS) {
        return Promise.reject(error);
      }

      if (isRefreshing) {
        // The replay below is this request's one retry, and it is marked as one: a replay whose
        // 401 lands after the window would otherwise start a refresh of its own. Measured against
        // axios 1.22.0 in this tree - a custom `_retry` key on a config reaches the adapter on a
        // re-dispatch, hasOwnProperty true - so the mark survives the merge. `_csrfRetry` on the
        // CSRF path depends on the same mechanism.
        originalRequest._retry = true;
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
              `${process.env.NEXT_PUBLIC_SERVER_URL}/api/refresh-token`,
              { role: "seller" },
              { withCredentials: true, headers },
            ),
          "seller",
        );
        
        isRefreshing = false;
        lastRefreshFinishedAt = Date.now();
        onRefreshSuccess();
        return axiosInstance(originalRequest);
      } catch (refreshError) {
        isRefreshing = false;
        // Row 323: a refusal ends the session, so the lead request and everything
        // parked behind it fail as a 401 - the status a page signs someone out
        // on. Every parked request is itself a 401, so the lead's error carries
        // the status its own error would have.
        if (refreshWasRefused(refreshError)) {
          onRefreshFailure(error);
          handleLogout();
          console.warn('Token refresh failed:', (refreshError as any)?.message);
          return Promise.reject(error);
        }
        // Row 285: the refresh did not answer the question - a 500, a timeout, a
        // lost connection - or the CSRF guard refused the call. The session
        // stays, so nothing here may look like an authentication failure: the
        // dashboard guard and the seller hook send a 400/401 straight to /login,
        // so rejecting with the request's own 401 would bounce a signed-in
        // seller to the login screen mid-task over a blip. The request fails
        // with the refresh's failure instead, which the page reports as a
        // failure, and the parked ones fail the same way.
        onRefreshFailure(refreshError);
        // Row 308: this condition lasts until the document reloads, so it is a
        // state rather than a toast - a four-second toast expired while every
        // request kept failing. The banner subscribes to it and stays up until a
        // refresh works (onRefreshSuccess clears it) or the seller reloads.
        const recovery = refreshRecoveryMessage(refreshError);
        if (recovery) {
          setSessionRecoveryNotice(recovery);
        }
        console.warn('Token refresh failed:', (refreshError as any)?.message);
        return Promise.reject(refreshError);
      }
    }

    if (error.response?.status >= 500 && showToast && !quiet) {
      if (currentTime - lastServerErrorToastAt > SERVER_ERROR_TOAST_WINDOW_MS) {
        lastServerErrorToastAt = currentTime;
        // Row 1850's shape, one status over: a 5xx that carries a sentence says what happened,
        // and the generic line under it would be a second, wrong account of one answer - the same
        // defect the 429 branch had. Marked either way, because a toast was shown, so a page that
        // catches the same error does not say it again. The window still applies: two 5xx in eight
        // seconds is one toast, and a page that catches the second still has the sentence to show.
        markToastShown(error);
        const refusal = serverSentenceOf(error);
        // "Try again in a moment" is advice about a read. On a write it is advice that can
        // duplicate the work: a 500 says the server failed, not that the write did not land -
        // the request may have committed and the answer been lost. So a write is told what the
        // status proves - nothing was confirmed - and to check before sending it again. The
        // buyer's instance already refuses retry advice on a gateway timeout for the same
        // reason, and the withdrawal route refuses it on a 429.
        //
        // The line names no way to check, the same as the buyer's and the admin's. It used to
        // end "if it is in the list, it went through", which is true of a list action and false
        // of the writes this app makes through the same interceptor: a product edit, a price
        // change, an image upload. The interceptor cannot tell which one failed, so the clause
        // is gone rather than keyed on a route list that would drift. All three apps say the
        // same sentence now.
        //
        // Which requests are writes is the shared predicate, not a list kept here. The list was
        // a fourth copy of the rule in the app. The two agree on every method the app sends and
        // on a missing method - canRetryMethod reads an absent method as GET, which is a read,
        // exactly as the list did. They differ on a verb that is neither GET nor HEAD nor one of
        // the four: the list called it a read, the shared rule calls it a write, which is the
        // safe side for a request that may have changed something. Nothing regressed either way;
        // what changed is that one rule answers instead of four copies.
        const writeRequest = !canRetryMethod(originalRequest);
        showToast(
          refusal ??
            (writeRequest
              ? 'The server had a problem with that request. Nothing was confirmed, so check before sending it again.'
              : 'The server had a problem with that request. Try again in a moment.'),
          'error',
        );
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
